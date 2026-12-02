/**
 * Org lifecycle — the write path for orgs and their memberships (§106 t-672).
 *
 * One module for every mutation the org API exposes, so the rules that make
 * an org administrable are stated once and every route inherits them:
 *
 * - **The install org is immutable in identity and status** (ruling b): it
 *   can be renamed, but never suspended, deleted or re-slugged — it is the one
 *   row principle 1 of the tenancy design promises always exists, and its id
 *   and slug are literals the guard, the hook and the migration name.
 * - **The install org's memberships are not this module's to shape.** Its
 *   roles follow the platform role (`initialMembershipFor`, re-applied by
 *   {@link syncInstallMembershipRole} whenever the platform role changes —
 *   ruling a on the feature), so a role change here is refused; and its
 *   membership is the account's floor at `single`, so a removal is refused
 *   too — an account leaves the install org by being erased.
 * - **An org keeps at least one OWNER.** Demoting or removing the last one is
 *   refused, the way `users/me` refuses to delete the last platform admin.
 *   Only the members API is held to this: `eraseUser` (Art. 17) is not
 *   conditional on org roles, so an org CAN be left owner-less by an
 *   erasure, and a platform admin — whom the policy admits everywhere —
 *   names a new OWNER through the same members route.
 * - **Only an OWNER confers or revokes OWNER.** The policy admits an org
 *   ADMIN to the roster, and this module is where ADMIN's "without the
 *   OWNER's standing" (`lib/tenancy/roles.ts`) is made true: an ADMIN may
 *   manage MEMBERs and other ADMINs, but may not grant `OWNER` (to anyone,
 *   themself included), change an OWNER's role, or remove an OWNER. Without
 *   this the last-OWNER guard protects the *count* of owners while letting a
 *   delegate rewrite *who* they are in two requests — promote self, remove
 *   the appointer — which is a takeover, not administration. The actor's
 *   standing is passed in ({@link MembershipActor}); a platform admin has it
 *   everywhere, which is how an owner-less org is repaired.
 * - **A removed member's sessions in that org are revoked**, the ones in
 *   their other orgs kept. The 5-minute session cookie cache is not a hole:
 *   the guard re-reads the membership on every request into a non-install
 *   org (`lib/tenancy/entry.ts`), so the removal is enforced at the next
 *   request, not at cache expiry.
 *
 * Every function takes a `db` so a smoke script can pass its own client and
 * a test can pass a double; nothing here reads the request or the tenant
 * context — the routes decide *who* may call these, the policy decides it
 * for them, and this module decides only *what* is a valid change.
 *
 * Errors are {@link OrgLifecycleError} — an `APIError` carrying a `code` and
 * the HTTP status, so every route answers them identically by letting them
 * propagate to the guard.
 *
 * @see lib/tenancy/membership.ts — the role rule, and the creation-time write path
 * @see lib/privacy/erase-org.ts — deletion, which is a privacy act rather than a lifecycle one
 * @see .context/tenancy/identity.md — the guide's lifecycle section
 */
import { Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { isUniqueViolationOn, UNIQUE_CONSTRAINTS } from '@/lib/db/unique-violation';
import { isSerializableConflict } from '@/lib/db/serializable-conflict';
import { logger } from '@/lib/logging';
import { APIError } from '@/lib/api/errors';
import { keepRunningAfterResponse } from '@/lib/api/after-response';
import { revokeUserSessions } from '@/lib/auth/sessions';
import { isPlatformAdmin } from '@/lib/auth/roles';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { isMultiTenant, runAsFounderRelease, runAsOrg } from '@/lib/tenancy/context';
import {
  countNonStaffMembers,
  hasOwnerStanding,
  healSignupRecord,
  initialMembershipFor,
  isPlatformStaff,
  releaseFoundedSignupOrgs,
  takesFirstOwnership,
} from '@/lib/tenancy/membership';
import { orgIdParamSchema, type OrgSettingsPatch } from '@/lib/validations/tenancy';
import {
  applyOrgSettingsPatch,
  definedEntries,
  orgCreatedSettings,
  ORG_AWAITING_FOUNDER_KEY,
  ORG_AWAITING_ONBOARDING_KEY,
  ORG_SIGNUP_PLAN_KEY,
  type OrgCreatedSource,
} from '@/lib/tenancy/org-settings';
import { applyFreeSignupPlan } from '@/lib/billing/signup-plan';
import { orgCreatedHookKeys, runOrgCreatedHooks } from '@/lib/tenancy/org-created-hooks';
import { invitationTakesSeat, refuseOverSeatsLimit } from '@/lib/tenancy/meters';
import {
  deleteInvitationsById,
  orgInvitationsFor,
  pendingInvitationsFor,
} from '@/lib/utils/invitation-token';
import {
  DEFAULT_ORG_ROLE,
  ORG_OWNER_ROLE,
  type OrgRole,
  type OrgStatus,
} from '@/lib/tenancy/roles';
import { forgetSubdomainHost } from '@/lib/tenancy/host-routing';
import { liveSubdomainNamesOf } from '@/lib/tenancy/subdomains';

/**
 * The delegates this module touches. Includes `$transaction`, so a
 * `Prisma.TransactionClient` does NOT satisfy it — these functions open their
 * own transactions and cannot be composed inside an outer one.
 * {@link syncInstallMembershipRole} is the exception, typed on
 * `orgMembership` alone precisely so `users/[id]` can call it from inside its
 * own transaction.
 */
export type LifecycleDb = Pick<PrismaClient, 'org' | 'orgMembership' | 'user' | '$transaction'>;

/** What a lifecycle rule refuses, and how a route should say so. */
export type OrgLifecycleErrorCode =
  | 'ORG_NOT_FOUND'
  | 'USER_NOT_FOUND'
  | 'SLUG_TAKEN'
  | 'INSTALL_ORG_IMMUTABLE'
  | 'INSTALL_ORG_MEMBERSHIP'
  | 'LAST_OWNER'
  | 'ALREADY_MEMBER'
  | 'NOT_A_MEMBER'
  | 'OWNER_STANDING'
  | 'ORG_NOT_ACTIVE'
  | 'TIER_NOT_GRANTABLE'
  | 'GRANT_NEEDS_MEMBER'
  | 'INVITATION_NOT_FOUND';

const STATUS_FOR: Record<OrgLifecycleErrorCode, number> = {
  ORG_NOT_FOUND: 404,
  USER_NOT_FOUND: 404,
  SLUG_TAKEN: 409,
  INSTALL_ORG_IMMUTABLE: 400,
  INSTALL_ORG_MEMBERSHIP: 400,
  LAST_OWNER: 400,
  ALREADY_MEMBER: 409,
  NOT_A_MEMBER: 404,
  OWNER_STANDING: 403,
  ORG_NOT_ACTIVE: 400,
  TIER_NOT_GRANTABLE: 400,
  GRANT_NEEDS_MEMBER: 409,
  INVITATION_NOT_FOUND: 404,
};

/**
 * A refused change. An `APIError`, so a route that lets it propagate gets
 * the right envelope from the guard's `handleAPIError` with no mapping of
 * its own: `status` is the HTTP answer and `code` goes in the envelope so a
 * client can branch on it without parsing the message.
 */
export class OrgLifecycleError extends APIError {
  declare readonly code: OrgLifecycleErrorCode;

  constructor(code: OrgLifecycleErrorCode, message: string) {
    super(message, code, STATUS_FOR[code]);
    this.name = 'OrgLifecycleError';
  }
}

/**
 * Who is making a membership change, as far as the ownership rule reads it:
 * a platform admin (the policy admits them to every org), or a member whose
 * role in THIS org the guard verified — `session.principal.orgRole`, which
 * the policy already required to be an administering role of the org the
 * URL names before the handler ran. The routes build it from the principal;
 * a script passes `{ platformAdmin: true }`.
 */
export interface MembershipActor {
  platformAdmin: boolean;
  orgRole?: string | null;
}

/**
 * The caller's standing, from what the guard verified: platform admin, or
 * their role in the org the request entered. Every org route that hands the
 * lifecycle an actor builds it here, so they cannot disagree about who has
 * owner standing.
 *
 * `session` is the one the guard handed the handler, so its role is the
 * presented one: inside any org but the install org a platform admin is not
 * one here (t-1032, `lib/auth/support-principal.ts`), and owner standing
 * comes from their membership's role alone — an ADMIN member cannot make
 * themselves OWNER.
 */
export function membershipActorOf(session: {
  user: { role?: string | null };
  principal: { orgRole?: string | null };
}): MembershipActor {
  return { platformAdmin: isPlatformAdmin(session.user), orgRole: session.principal.orgRole };
}

function requireOwnerStanding(actor: MembershipActor, what: string): void {
  if (!hasOwnerStanding(actor)) {
    throw new OrgLifecycleError('OWNER_STANDING', `Only an owner may ${what}`);
  }
}

/**
 * The org row as the lifecycle returns it.
 *
 * `settings` is the whole JSON column, the platform's `retention` slice
 * (§108 t-713) and whatever else a fork keeps beside it. Every caller of this
 * type is platform-admin-only; the member-facing org read publishes the
 * validated slice alone, not the raw column.
 */
export interface OrgRecord {
  id: string;
  slug: string;
  name: string;
  status: OrgStatus;
  settings: Prisma.JsonValue;
  createdAt: Date;
  updatedAt: Date;
}

/** A membership row as the lifecycle returns it. */
export interface MembershipRecord {
  id: string;
  orgId: string;
  userId: string;
  role: OrgRole;
  createdAt: Date;
  updatedAt: Date;
}

/** Isolation for the owner-count-then-write transactions (see `changeMemberRole`). */
const SERIALIZABLE = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable } as const;

const orgSelect = {
  id: true,
  slug: true,
  name: true,
  status: true,
  settings: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.OrgSelect;

const membershipSelect = {
  id: true,
  orgId: true,
  userId: true,
  role: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.OrgMembershipSelect;

async function requireOrg(orgId: string, db: LifecycleDb): Promise<OrgRecord> {
  const org = await db.org.findUnique({ where: { id: orgId }, select: orgSelect });
  if (!org) throw new OrgLifecycleError('ORG_NOT_FOUND', 'Organisation not found');
  return org;
}

/**
 * A user who can hold a membership: exists, and is not the seeded SERVICE
 * config-owner — it holds platform `ADMIN` but never signs in, and making it
 * an org OWNER would hand an org to an account nobody can act as.
 */
async function requireManageableUser(
  userId: string,
  db: LifecycleDb
): Promise<{ id: string; email: string; role: string | null; accountType: string }> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, role: true, accountType: true },
  });
  if (!user || user.accountType === 'SERVICE') {
    throw new OrgLifecycleError('USER_NOT_FOUND', 'User not found');
  }
  return user;
}

async function requireSlugFree(slug: string, exceptOrgId: string | null, db: LifecycleDb) {
  const taken = await db.org.findUnique({ where: { slug }, select: { id: true } });
  if (taken && taken.id !== exceptOrgId) {
    throw new OrgLifecycleError('SLUG_TAKEN', 'An organisation with that slug already exists');
  }
}

/**
 * Create an org, naming its founding OWNER in the same write when one is
 * given. The pre-check on the slug gives a clean 409; a race past it
 * surfaces as Prisma's P2002 on `org_slug_key`, which is answered with the
 * same 409 `SLUG_TAKEN` (t-814). Any other unique violation goes to the
 * shared handler.
 *
 * Once the org is committed it runs the app's org-created hooks (§134
 * t-1061), recorded as owed in the same INSERT so a failed one is retried by
 * the maintenance job (`lib/tenancy/org-created-hooks.ts`), and then gets its
 * own instances of the platform agents (§116 t-724) — see
 * {@link materialisePlatformAgents}. `source` tells the hooks how the org was
 * made; a caller that names none is an app's own (`'app'`).
 */
export async function createOrg(
  input: { slug: string; name: string; ownerUserId?: string; source?: OrgCreatedSource },
  db: LifecycleDb = prisma
): Promise<OrgRecord> {
  await requireSlugFree(input.slug, null, db);
  const owner = input.ownerUserId ? await requireManageableUser(input.ownerUserId, db) : null;
  // The app's org-created hooks this org is owed, recorded in the same
  // INSERT so a crash after the commit still leaves them owed (t-1061).
  const settings = orgCreatedSettings(orgCreatedHookKeys(), input.source ?? 'app');
  const org = await insertOrg(input, settings, owner?.id ?? null, db);

  logger.info('Org created', { orgId: org.id, slug: org.slug, ownerUserId: owner?.id ?? null });
  if (!settings) {
    await materialisePlatformAgents(org.id);
    return org;
  }
  await setUpCreatedOrg(org.id, owner?.id ?? null);
  // The row as inserted still lists every hook as owed; answer with what the
  // hooks left, so a caller is not told setup is pending when it is not.
  const current = await db.org
    .findUnique({ where: { id: org.id }, select: orgSelect })
    .catch((err: unknown) => {
      logger.warn('Org created, but could not be re-read after its hooks; answering as inserted', {
        orgId: org.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    });
  return current ?? org;
}

/**
 * Create the org a self-serve signup will found (§134 t-1062), before the
 * founder's user row exists: `userCreateBeforeHook` records the org on that
 * row, so it must exist first.
 *
 * It is created with no member, marked as awaiting its founder
 * (`Org.settings.awaitingFounder`), and with the app's org-created hooks
 * recorded as owed but **not run**: a hook is told the org's owner, and there
 * is none yet. Nor are the platform agents placed. (The `platformAgents` job
 * may still reach a marked org; what it writes cascades with the org.) The mark
 * is removed once the founder is a member **and can act there**: the install
 * does not require a verified address, or theirs is verified, or they have
 * had a session. That is the transaction that writes the founder's membership
 * (`writeNewUserMemberships`, `healSignupRecord`) when it already holds, else
 * their verification or sign-in ({@link completeFoundedSignupOrgs}); then {@link completeSignupOrg} runs
 * both. So an email signup whose address is never proven gets an org row and
 * none of the app's setup (the `platformAgents` job may still place agents).
 * The org-created retry job skips a marked org, and releases the mark itself
 * for a founder who can act but whose release was missed.
 *
 * A signup that fails after this (the user INSERT is refused) leaves a marked
 * org with no member that no user's signup record names; the
 * `abandonedSignupOrgs` maintenance job deletes it
 * (`sweepAbandonedSignupOrgs`, `lib/tenancy/signup-org.ts`). The mark is what
 * tells it from a live org that has lost its members: it never had one.
 */
export async function createSignupOrg(
  input: { slug: string; name: string; signupPlanKey?: string | null },
  db: LifecycleDb = prisma
): Promise<OrgRecord> {
  await requireSlugFree(input.slug, null, db);
  const settings = {
    ...orgCreatedSettings(orgCreatedHookKeys(), 'signup'),
    [ORG_AWAITING_FOUNDER_KEY]: true,
    // The plan the signup link chose, already checked against the registered
    // plans; taken up once the founder can act (§139 t-1096).
    ...(input.signupPlanKey ? { [ORG_SIGNUP_PLAN_KEY]: input.signupPlanKey } : {}),
  };
  const org = await insertOrg({ slug: input.slug, name: input.name }, settings, null, db);
  logger.info('Org created for a signup, awaiting its founder', {
    orgId: org.id,
    slug: org.slug,
  });
  return org;
}

/**
 * Run what {@link createSignupOrg} deferred, once the founder's membership
 * exists: the app's org-created hooks, told the founder as owner, then the
 * platform agents. Called once the org's awaiting-founder mark is removed: by
 * the signup's after hook and the sign-in heal when their membership write
 * removed it, and by {@link completeFoundedSignupOrgs}. Callers on a request
 * run it after the response, since a hook may take seconds. Never throws:
 * whatever fails is caught up by the `orgCreatedHooks` and `platformAgents`
 * maintenance jobs.
 *
 * At `multi` it enters the new org itself (t-1084), whatever context the
 * caller is in (an auth hook's stack has none; a heal may run inside another
 * org's), as the `orgCreatedHooks` job does for each org it retries: the
 * hooks' lease is raw SQL, which the data layer refuses outside a context, and
 * the hooks must see the new org. Signup orgs are only made at `multi`; at `single`
 * nothing is entered, as before.
 */
export async function completeSignupOrg(orgId: string, ownerUserId: string): Promise<void> {
  logger.info('Signup org founded', { orgId, ownerUserId });
  // A free plan the signup chose goes on once the app's setup is done, so a
  // default its org-created hook writes does not replace it; one a hook still
  // owed holds back is applied by the `signupPlans` sweep (§139 t-1096). A
  // paid one is the founder's to start: the signup goes on to its checkout.
  const setUp = async () => {
    await setUpCreatedOrg(orgId, ownerUserId);
    await applyFreeSignupPlan(orgId, ownerUserId, { fromSetup: true });
  };
  await (isMultiTenant() ? runAsOrg(orgId, setUp, { source: 'job' }) : setUp());
}

/**
 * Set up the signup orgs `userId` founded whose setup waited for them to be
 * able to act there (§134 t-1062): release each one's awaiting-founder mark
 * (`releaseFoundedSignupOrgs`) and run {@link completeSignupOrg}. Called when
 * they verify their address, and at every sign-in with `signingIn` (a session
 * is being minted, so they can act). With nothing marked it is one query that
 * changes nothing. Never throws: a release that fails is logged, and the
 * `orgCreatedHooks` job's backstop releases the org later.
 */
export async function completeFoundedSignupOrgs(
  userId: string,
  options: { signingIn?: boolean } = {}
): Promise<void> {
  const release = () => releaseFoundedSignupOrgs({ userId, signingIn: options.signingIn });
  let founded: Array<{ orgId: string; ownerUserId: string }>;
  try {
    // The release reads and writes across orgs by design, and runs on an auth
    // hook's stack, which entered none: at `multi` its raw SQL needs the
    // system scope or the data layer refuses it (t-1084). Its own scope, logged
    // at debug, because it runs on every sign-in.
    founded = isMultiTenant() ? await runAsFounderRelease(userId, release) : await release();
  } catch (error) {
    logger.error('Failed to release a verified founder’s signup org', error, { userId });
    return;
  }
  for (const { orgId, ownerUserId } of founded) {
    await completeSignupOrg(orgId, ownerUserId);
  }
}

/**
 * The app's setup first, so a provider it grants is there for the platform
 * agents' bindings to be picked from. Never fatal: what fails stays owed and
 * the `orgCreatedHooks` maintenance job retries it.
 */
async function setUpCreatedOrg(orgId: string, ownerUserId: string | null): Promise<void> {
  await runOrgCreatedHooks(orgId, { ownerUserId });
  await materialisePlatformAgents(orgId);
}

/**
 * The INSERT both creates share, with the founding OWNER's membership in the
 * same transaction when one is named. The pre-check on the slug gives a clean
 * 409; a race past it surfaces as Prisma's P2002 on `org_slug_key`, answered
 * with the same 409 `SLUG_TAKEN` (t-814).
 */
async function insertOrg(
  input: { slug: string; name: string },
  settings: Prisma.InputJsonObject | undefined,
  ownerId: string | null,
  db: LifecycleDb
): Promise<OrgRecord> {
  let healedSignupOrg: string | null = null;
  const org = await db
    .$transaction(async (tx) => {
      const created = await tx.org.create({
        data: {
          slug: input.slug,
          name: input.name,
          // Every org starts with its onboarding unfinished until the app
          // marks it done (§134 t-1063); the install org is never made here.
          settings: { ...settings, [ORG_AWAITING_ONBOARDING_KEY]: true },
        },
        select: orgSelect,
      });
      if (ownerId) {
        healedSignupOrg = await healSignupRecord(ownerId, tx);
        await tx.orgMembership.create({
          data: { orgId: created.id, userId: ownerId, role: ORG_OWNER_ROLE },
        });
      }
      return created;
    })
    .catch((err: unknown) => {
      if (isUniqueViolationOn(err, UNIQUE_CONSTRAINTS.orgSlug)) {
        throw new OrgLifecycleError('SLUG_TAKEN', 'An organisation with that slug already exists');
      }
      throw err;
    });
  if (ownerId) setUpHealedSignupOrg(healedSignupOrg, ownerId);
  return org;
}

/**
 * Run the deferred setup of a signup org a `healSignupRecord()` just gave its
 * founder (§134 t-1062), after the response, once the writer's transaction
 * has committed. Nothing when the heal founded none.
 */
function setUpHealedSignupOrg(orgId: string | null, ownerUserId: string): void {
  if (!orgId) return;
  keepRunningAfterResponse(
    () => completeSignupOrg(orgId, ownerUserId),
    'Setting up a healed signup org',
    { orgId, userId: ownerUserId }
  );
}

/**
 * Give a newly created org its platform agents: the judges, the clean-up
 * assistant, the MCP identity and the rest (`reconcile-platform-agents.ts`).
 *
 * After the commit, so the org exists for the reconcile's own scope, and
 * never fatal: the org is created either way, and a failure here is caught
 * up by the `platformAgents` maintenance job, which reconciles any org whose
 * marker is missing. Imported on use, so the org routes that import this
 * module do not load the orchestration layer to rename a member.
 *
 * It writes through the application client, not `createOrg`'s `db`: that
 * parameter exists so the lifecycle's own tests can hand in a double, and
 * every production caller passes nothing.
 */
async function materialisePlatformAgents(orgId: string): Promise<void> {
  try {
    const { reconcilePlatformAgents } =
      await import('@/lib/orchestration/agents/reconcile-platform-agents');
    await reconcilePlatformAgents(orgId);
  } catch (err) {
    logger.error('Platform agents not materialised for the new org; the maintenance job retries', {
      orgId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Rename, re-slug, suspend or reinstate an org.
 *
 * The install org accepts a new name and nothing else: its slug is a
 * literal (`INSTALL_ORG_SLUG`) the migration and the smoke name, and its
 * status is what "one org always exists" means — a suspended install org
 * would refuse every request at `single`.
 *
 * Suspension itself writes only the status. Sessions are left standing on
 * purpose: the guard refuses entry to a suspended org on every request, and
 * the switch is the member's way to their other orgs. Reinstating is the
 * same write back, with nothing to repair.
 *
 * **A `settings` patch is a read-modify-write, so it takes a transaction**
 * (§108 t-713). `Org.settings` is one JSON column holding the platform's
 * `retention` slice beside whatever a fork keeps there, and writing it means
 * reading the current object to preserve the rest. Under the default READ
 * COMMITTED two concurrent patches would each read the object before the
 * other wrote, and the second would silently drop the first's slice — the
 * same shape, and the same answer, as the owner-count writes below. Patches
 * that do not touch `settings` are a single update, exactly as before.
 */
export async function updateOrg(
  orgId: string,
  patch: OrgPatch,
  db: LifecycleDb = prisma
): Promise<OrgRecord> {
  return (await updateOrgReportingPrevious(orgId, patch, db)).org;
}

/** What {@link updateOrg} accepts. */
export interface OrgPatch {
  name?: string;
  slug?: string;
  status?: OrgStatus;
  settings?: OrgSettingsPatch;
}

/**
 * {@link updateOrg}, also returning the `settings` column as it stood before
 * the write — read inside the write's transaction for a settings patch, so it
 * is the value this write replaced. For an audit entry that records what a cap
 * was changed from.
 */
export async function updateOrgReportingPrevious(
  orgId: string,
  patch: OrgPatch,
  db: LifecycleDb = prisma
): Promise<{ org: OrgRecord; previousSettings: Prisma.JsonValue }> {
  const current = await requireOrg(orgId, db);

  if (orgId === INSTALL_ORG_ID) {
    if (patch.status !== undefined && patch.status !== current.status) {
      throw new OrgLifecycleError(
        'INSTALL_ORG_IMMUTABLE',
        'The install organisation cannot be suspended'
      );
    }
    if (patch.slug !== undefined && patch.slug !== current.slug) {
      throw new OrgLifecycleError(
        'INSTALL_ORG_IMMUTABLE',
        'The install organisation’s slug cannot be changed'
      );
    }
  }

  if (patch.slug !== undefined && patch.slug !== current.slug) {
    await requireSlugFree(patch.slug, orgId, db);
  }

  const data: Prisma.OrgUpdateInput = {
    ...(patch.name !== undefined && { name: patch.name }),
    ...(patch.slug !== undefined && { slug: patch.slug }),
    ...(patch.status !== undefined && { status: patch.status }),
  };

  // Keyed on `settings`, not on one slice of it: a patch naming any slice of
  // the column (`retention`, `quotas`) takes the transaction.
  const settingsPatch = patch.settings;

  let previousSettings: Prisma.JsonValue = current.settings;
  const write =
    settingsPatch === undefined
      ? db.org.update({ where: { id: orgId }, data, select: orgSelect })
      : db.$transaction(async (tx) => {
          // Re-read inside the transaction: `current` was read before the
          // slug check and is not the row this write is merging into.
          const row = await tx.org.findUnique({
            where: { id: orgId },
            select: { settings: true },
          });
          if (!row) throw new OrgLifecycleError('ORG_NOT_FOUND', 'Organisation not found');
          previousSettings = row.settings;
          return tx.org.update({
            where: { id: orgId },
            data: {
              ...data,
              settings: applyOrgSettingsPatch(row.settings, settingsPatch),
            },
            select: orgSelect,
          });
        }, SERIALIZABLE);
  // A rename racing another past the slug check: the same answer as the check.
  const updated = await write.catch((err: unknown) => {
    if (isUniqueViolationOn(err, UNIQUE_CONSTRAINTS.orgSlug)) {
      throw new OrgLifecycleError('SLUG_TAKEN', 'An organisation with that slug already exists');
    }
    throw err;
  });

  // A suspended org's names stop resolving, and a reinstated org's start
  // again, at once in this process; every other within the host cache's TTL
  // (§140 t-1138).
  if (patch.status !== undefined && patch.status !== current.status) {
    for (const name of await liveSubdomainNamesOf(orgId)) forgetSubdomainHost(name);
  }

  logger.info('Org updated', {
    orgId,
    changes: Object.keys(patch),
    ...(patch.status !== undefined && patch.status !== current.status && { status: patch.status }),
    ...(settingsPatch?.retention !== undefined && {
      retention: definedEntries(settingsPatch.retention) === null ? 'cleared' : 'set',
    }),
    ...(settingsPatch?.quotas !== undefined && {
      quotas: definedEntries(settingsPatch.quotas) === null ? 'cleared' : 'set',
    }),
  });
  return { org: updated, previousSettings };
}

/**
 * Add an existing user to an org.
 *
 * `role` defaults to `MEMBER`, except that when no role was asked for, the
 * first person who is not platform staff to join a non-install org becomes
 * its `OWNER` — the invitation path's bootstrap, one rule for both
 * (`takesFirstOwnership`), so an org created without a named owner still
 * gets one from its first real member, whatever staff are in it already. It
 * needs an actor with owner standing, as an explicit `OWNER` does, so an org
 * ADMIN never triggers it. Unlike that
 * path an explicit role is honoured: this is an API call by someone who
 * chose the role, not an invitation whose author could not know the org
 * would be empty when it was accepted.
 *
 * On the install org the role is never the caller's to pick — it follows the
 * platform role — so a body `role` is refused and the rule's answer is
 * written instead. An explicit `OWNER` needs the actor's owner standing.
 *
 * **The org's seats limit (§135 t-1035)** refuses an actor who is not
 * platform staff with a 403 (`refuseOverSeatsLimit`), after the checks above
 * so a request wrong for another reason is told that reason. A user who is
 * platform staff (a platform `ADMIN`) takes no seat. A user with an open invitation into the org
 * already holds one, so the org need only be within its limit. Accepting an
 * invitation passes `seatHeld`: it was counted when issued, and is honoured
 * even if the limit was lowered since. An app's own `seats` count keeps the
 * rules these rest on (`lib/tenancy/meters.ts`).
 */
export async function addMember(
  orgId: string,
  userId: string,
  role: OrgRole | undefined,
  actor: MembershipActor,
  db: LifecycleDb = prisma,
  options: { seatHeld?: boolean; tiers?: readonly string[] } = {}
): Promise<MembershipRecord & { tiers: string[] }> {
  if (role === ORG_OWNER_ROLE) requireOwnerStanding(actor, 'add a member as an owner');
  // Tiers widen a MEMBER only (t-1123): asked beside another role, or in the
  // install org, they are refused, as the invite route and setMemberTiers
  // refuse them, rather than dropped. With no role asked, the first-owner
  // bootstrap may still make the newcomer OWNER, or a healed signup record
  // ADMIN; their role then opens every tier, the grant is not written, and
  // the answer's `tiers` says so (`[]`) rather than read as granted (t-1126).
  if ((options.tiers?.length ?? 0) > 0) {
    if (orgId === INSTALL_ORG_ID) {
      throw new OrgLifecycleError(
        'INSTALL_ORG_MEMBERSHIP',
        'Tiers cannot be granted in the install organisation'
      );
    }
    if (role !== undefined && role !== DEFAULT_ORG_ROLE) {
      throw new OrgLifecycleError(
        'GRANT_NEEDS_MEMBER',
        'Only a member can be granted tiers; owners and admins already open every one'
      );
    }
  }
  const tiers = await checkGrantableTiers(options.tiers ?? []);
  await requireOrg(orgId, db);
  const user = await requireManageableUser(userId, db);

  const existing = await db.orgMembership.findUnique({
    where: { orgId_userId: { orgId, userId } },
    select: { id: true },
  });
  if (existing) {
    throw new OrgLifecycleError('ALREADY_MEMBER', 'That user is already a member');
  }

  let effectiveRole: OrgRole;
  if (orgId === INSTALL_ORG_ID) {
    if (role !== undefined) {
      throw new OrgLifecycleError(
        'INSTALL_ORG_MEMBERSHIP',
        'Roles in the install organisation follow the platform role and cannot be set here'
      );
    }
    effectiveRole = initialMembershipFor(user).role;
  } else if (role !== undefined) {
    effectiveRole = role;
  } else {
    const nonStaff = await countNonStaffMembers(orgId, db);
    effectiveRole = takesFirstOwnership(user, nonStaff, hasOwnerStanding(actor))
      ? ORG_OWNER_ROLE
      : DEFAULT_ORG_ROLE;
  }

  if (!isPlatformStaff(user)) {
    await refuseOverSeatsLimit(orgId, actor, {
      seatHeld: options.seatHeld,
      alreadyHeld: () => holdsInvitationInto(orgId, user.email),
    });
  }

  // Placed by hand: a signup record that survived a failed write is paid and
  // cleared first (t-838), in the same transaction.
  //
  // Writing tiers reads the role and then writes the grant beside it, so that
  // transaction runs SERIALIZABLE, as `changeMemberRole` and `setMemberTiers`
  // do: a concurrent move off MEMBER (which deletes grants) would otherwise
  // land between the two and leave a grant beside an ADMIN, handed back on a
  // later demotion (t-1127). Without tiers there is no such pair to guard.
  // SERIALIZABLE answers a clash by failing one side (P2034); that side is
  // re-run from the top, so it reads what the other committed, rather than
  // answering a person adding a member or accepting an invitation with a 500.
  let healedSignupOrg: string | null = null;
  const attempt = () =>
    db.$transaction(
      async (tx) => {
        healedSignupOrg = await healSignupRecord(userId, tx);
        // The record may have named this very org, in which case it is now written
        // — with the role the invitation gave. A role the caller asked for wins
        // over it (review round 3); with none asked, the invitation's stands.
        const healedRow = await tx.orgMembership.findUnique({
          where: { orgId_userId: { orgId, userId } },
          select: { ...membershipSelect, grant: { select: { tiers: true } } },
        });
        let written: MembershipRecord;
        // What the membership's grant lists once this transaction commits.
        let held: string[] = [];
        if (!healedRow) {
          written = await tx.orgMembership.create({
            data: { orgId, userId, role: effectiveRole },
            select: membershipSelect,
          });
        } else if (role === undefined || healedRow.role === effectiveRole) {
          const { grant, ...healed } = healedRow;
          written = healed;
          held = grant?.tiers ?? [];
        } else {
          written = await tx.orgMembership.update({
            where: { orgId_userId: { orgId, userId } },
            data: { role: effectiveRole },
            select: membershipSelect,
          });
          // The healed membership's role changed: a grant the heal wrote beside a
          // MEMBER goes when the role leaves MEMBER, as in `changeMemberRole`, so
          // a later demotion cannot bring it back.
          if (written.role !== DEFAULT_ORG_ROLE) {
            await tx.orgMembershipGrant.deleteMany({ where: { membershipId: written.id } });
          }
        }
        // The tiers the caller granted (t-1123), in the same transaction, beside
        // a MEMBER only: a membership that became an OWNER by the first-owner
        // bootstrap takes none. A grant the heal already wrote is replaced.
        if (tiers.length > 0 && orgId !== INSTALL_ORG_ID && written.role === DEFAULT_ORG_ROLE) {
          await writeGrant(tx, written.id, tiers);
          held = tiers;
        }
        return { ...written, tiers: held };
      },
      tiers.length > 0 ? SERIALIZABLE : undefined
    );
  const membership = await retryingConflicts(attempt);

  setUpHealedSignupOrg(healedSignupOrg, userId);
  // Logged by each caller, which knows what the add was (t-1128): the members
  // route with the actor, an accepted invitation as an acceptance.
  return membership;
}

/** How many times a write is tried when SERIALIZABLE fails it (P2034). */
const CONFLICT_ATTEMPTS = 3;

/** `run`, re-run from the top when SERIALIZABLE fails it (P2034), up to {@link CONFLICT_ATTEMPTS} times. */
async function retryingConflicts<T>(run: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await run();
    } catch (error) {
      if (!isSerializableConflict(error) || tries >= CONFLICT_ATTEMPTS) throw error;
    }
  }
}

/**
 * Does an open invitation into the org already hold this address's seat, by
 * the seats count's own rule (`invitationTakesSeat`)? A read that fails
 * answers yes, so the seats check asks only whether the org is within its
 * limit: a limit fails open (`lib/tenancy/meters.ts`).
 */
async function holdsInvitationInto(orgId: string, email: string): Promise<boolean> {
  try {
    const { readable } = await pendingInvitationsFor(email.toLowerCase());
    return readable.some((inv) => invitationTakesSeat(inv.metadata, orgId));
  } catch (error) {
    logger.error("lifecycle: could not read a user's open invitations for the seats check", {
      orgId,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

/**
 * May this actor invite someone into the org, as `role`? (§111 t-813)
 *
 * The invitation's half of {@link addMember}'s rules, asked before the
 * invitation is issued rather than when it is accepted. An explicit `OWNER`
 * needs the actor's owner standing,
 * so an ADMIN cannot appoint an owner by invitation any more than by role
 * change. The install org is refused: its memberships follow the platform
 * role, so inviting into it is the platform's invitation
 * (`POST /api/v1/users/invite`), which also sets that role. A suspended org
 * issues no new invitations. One issued before the suspension can still be
 * accepted; its member is then refused at entry, like every member of a
 * suspended org (`.context/tenancy/identity.md`). No role means the
 * acceptance-time rule decides (`membershipForNewUser`, which asks the
 * issuer's owner standing again then, for the first-owner bootstrap). An
 * explicit `OWNER` is asked again then too, and narrows to `MEMBER` once the
 * issuer's standing has lapsed (#1235), so this check is not the last word on
 * it. Answers the org, so the route can name it in the invitation email.
 */
export async function checkInvitationInto(
  orgId: string,
  role: OrgRole | undefined,
  actor: MembershipActor,
  db: LifecycleDb = prisma
): Promise<OrgRecord> {
  // The install org first: it takes no invitation from here at any role, so
  // that is the reason to give, not the caller's standing.
  if (orgId === INSTALL_ORG_ID) {
    throw new OrgLifecycleError(
      'INSTALL_ORG_MEMBERSHIP',
      'Members of the install organisation are invited from Users, where their platform role is set'
    );
  }
  if (role === ORG_OWNER_ROLE) requireOwnerStanding(actor, 'invite someone as an owner');
  const org = await requireOrg(orgId, db);
  if (org.status !== 'ACTIVE') {
    throw new OrgLifecycleError('ORG_NOT_ACTIVE', 'A suspended organisation cannot invite members');
  }
  return org;
}

/**
 * Withdraw the org's pending invitation for `email` (t-1172), for the org's
 * own admin. Only the org's own invitation goes: another org's for the same
 * address, and a platform invitation into this org (the platform's, revoked
 * from Users), are left and read as not found. An OWNER invitation needs the
 * actor's owner standing, as inviting as OWNER does and as re-sending one
 * does, so an ADMIN cannot cancel the invitation of the owner who will
 * outrank them; an expired one does not, since it can make no one an owner.
 * Expired rows go too: withdrawing one is a cleanup.
 *
 * Answers the rows withdrawn and the org role they granted.
 */
export async function withdrawInvitation(
  orgId: string,
  email: string,
  actor: MembershipActor
): Promise<{ withdrawn: number; orgRole: string | null }> {
  const rows = await orgInvitationsFor(email, orgId);
  if (rows.length === 0) {
    throw new OrgLifecycleError('INVITATION_NOT_FOUND', 'Invitation not found');
  }
  // Only a live OWNER invitation needs owner standing: an expired one can no
  // longer make anyone an owner, and clearing it is housekeeping.
  const now = new Date();
  const owner = rows.some((row) => row.metadata.orgRole === ORG_OWNER_ROLE && row.expiresAt > now);
  if (owner) requireOwnerStanding(actor, 'withdraw an owner’s invitation');

  const withdrawn = await deleteInvitationsById(rows.map((row) => row.id));
  // Accepted, declined or withdrawn by someone else between the read and here.
  if (withdrawn === 0) {
    throw new OrgLifecycleError('INVITATION_NOT_FOUND', 'Invitation not found');
  }
  // The role of the newest row: the invitation the admin saw in the list.
  return { withdrawn, orgRole: rows[0].metadata.orgRole ?? null };
}

/**
 * Change a member's role. Refused on the install org (the role follows the
 * platform role); granting `OWNER`, or changing an OWNER's role, needs the
 * actor's owner standing; and demoting the org's last OWNER is refused.
 *
 * The owner count and the write run in one SERIALIZABLE transaction: under
 * the default READ COMMITTED a `count` followed by an `update` takes no lock,
 * so two concurrent demotions could each see the other OWNER still standing
 * and leave the org owner-less. At SERIALIZABLE one of them fails with a
 * serialization error instead (a 500 the caller retries), which is the
 * cheaper of the two failures — an owner-less org is repairable by a
 * platform admin, but only once someone notices.
 */
export async function changeMemberRole(
  orgId: string,
  userId: string,
  role: OrgRole,
  actor: MembershipActor,
  db: LifecycleDb = prisma
): Promise<MembershipRecord> {
  if (orgId === INSTALL_ORG_ID) {
    throw new OrgLifecycleError(
      'INSTALL_ORG_MEMBERSHIP',
      'Roles in the install organisation follow the platform role; change the user’s platform role instead'
    );
  }
  if (role === ORG_OWNER_ROLE) requireOwnerStanding(actor, 'make a member an owner');

  const updated = await db.$transaction(async (tx) => {
    const membership = await tx.orgMembership.findUnique({
      where: { orgId_userId: { orgId, userId } },
      select: { role: true },
    });
    if (!membership) throw new OrgLifecycleError('NOT_A_MEMBER', 'Member not found');

    if (membership.role === ORG_OWNER_ROLE) {
      requireOwnerStanding(actor, 'change an owner’s role');
    }

    if (membership.role === ORG_OWNER_ROLE && role !== ORG_OWNER_ROLE) {
      const owners = await tx.orgMembership.count({ where: { orgId, role: ORG_OWNER_ROLE } });
      if (owners <= 1) {
        throw new OrgLifecycleError(
          'LAST_OWNER',
          'Cannot demote the last owner. Make another member an owner first.'
        );
      }
    }

    const changed = await tx.orgMembership.update({
      where: { orgId_userId: { orgId, userId } },
      data: { role },
      select: membershipSelect,
    });
    // A grant widens a MEMBER only (t-1123). Cleared when the role leaves
    // MEMBER, not kept inert: a later demotion back to MEMBER would otherwise
    // quietly hand back tiers granted long before.
    if (role !== DEFAULT_ORG_ROLE) {
      await tx.orgMembershipGrant.deleteMany({ where: { membershipId: changed.id } });
    }
    return changed;
  }, SERIALIZABLE);

  // Logged by the route, which knows the actor (t-1128): a second line here
  // counted every change twice. Its only caller is that route.
  return updated;
}

/** A member's granted tiers, as {@link setMemberTiers} answers. */
export interface MemberTiersRecord {
  orgId: string;
  userId: string;
  tiers: string[];
}

/**
 * Set the named tiers a MEMBER holds in the org (t-1123): their grant lists
 * exactly `tiers`, in registration order. An empty list removes the grant.
 *
 * Refused: the install org (`INSTALL_ORG_MEMBERSHIP`, its roles follow the
 * platform role); someone not a member (`NOT_A_MEMBER`, 404); a member who
 * is not a MEMBER (`GRANT_NEEDS_MEMBER`, 409), because their role already
 * opens every named tier and a grant widens a MEMBER only; and any tier that
 * is not registered and grantable (`TIER_NOT_GRANTABLE`, 400, naming them),
 * rather than writing the rest.
 *
 * Who may set it is the route's admission: an org OWNER or ADMIN, or a
 * platform admin. An ADMIN may grant tiers to anyone, as they may invite:
 * every named tier is narrower than their own role.
 */
export async function setMemberTiers(
  orgId: string,
  userId: string,
  tiers: readonly string[],
  db: Pick<PrismaClient, 'orgMembership' | '$transaction'> = prisma
): Promise<MemberTiersRecord> {
  if (orgId === INSTALL_ORG_ID) {
    throw new OrgLifecycleError(
      'INSTALL_ORG_MEMBERSHIP',
      'Tiers cannot be granted in the install organisation'
    );
  }
  const granted = await checkGrantableTiers(tiers);

  await db.$transaction(async (tx) => {
    const membership = await tx.orgMembership.findUnique({
      where: { orgId_userId: { orgId, userId } },
      select: { id: true, role: true },
    });
    if (!membership) throw new OrgLifecycleError('NOT_A_MEMBER', 'Member not found');
    if (granted.length === 0) {
      await tx.orgMembershipGrant.deleteMany({ where: { membershipId: membership.id } });
      return;
    }
    if (membership.role !== DEFAULT_ORG_ROLE) {
      throw new OrgLifecycleError(
        'GRANT_NEEDS_MEMBER',
        'Only a member can be granted tiers; owners and admins already open every one'
      );
    }
    await writeGrant(tx, membership.id, granted);
  }, SERIALIZABLE);

  // Logged by the route, which knows the actor, as a role change is (t-1128).
  return { orgId, userId, tiers: granted };
}

/**
 * `asked`, checked against the grantable tiers and put in registration order;
 * throws `TIER_NOT_GRANTABLE` naming any that is not. What every write a
 * person asked for goes through: `setMemberTiers`, `addMember`, and the org
 * invite route. Loaded lazily: the tier registry runs the app's init, whose
 * scaffold may import this module.
 */
export async function checkGrantableTiers(asked: readonly string[]): Promise<string[]> {
  if (asked.length === 0) return [];
  const { grantableTiersAmong, ungrantableTiersAmong } = await import('@/lib/tenancy/tier-grants');
  const refused = ungrantableTiersAmong(asked);
  if (refused.length > 0) {
    throw new OrgLifecycleError(
      'TIER_NOT_GRANTABLE',
      `These tiers cannot be granted: ${refused.join(', ')}`
    );
  }
  return grantableTiersAmong(asked);
}

/** Write the grant on `membershipId` to list exactly `tiers`. */
function writeGrant(
  tx: Pick<Prisma.TransactionClient, 'orgMembershipGrant'>,
  membershipId: string,
  tiers: readonly string[]
) {
  return tx.orgMembershipGrant.upsert({
    where: { membershipId },
    create: { membershipId, tiers: [...tiers] },
    update: { tiers: [...tiers] },
  });
}

/**
 * Remove a member. Refused on the install org; removing an OWNER needs the
 * actor's owner standing; and the org's last OWNER is refused. The user's
 * sessions acting in this org are revoked once the row is gone; their
 * sessions in other orgs are untouched. Same SERIALIZABLE transaction as
 * {@link changeMemberRole}, for the same reason.
 *
 * Returns the number of sessions revoked so the route can say so.
 */
export async function removeMember(
  orgId: string,
  userId: string,
  actor: MembershipActor,
  db: LifecycleDb = prisma
): Promise<{ revokedSessions: number }> {
  if (orgId === INSTALL_ORG_ID) {
    throw new OrgLifecycleError(
      'INSTALL_ORG_MEMBERSHIP',
      'A user cannot be removed from the install organisation; delete the account instead'
    );
  }

  await db.$transaction(async (tx) => {
    const membership = await tx.orgMembership.findUnique({
      where: { orgId_userId: { orgId, userId } },
      select: { role: true },
    });
    if (!membership) throw new OrgLifecycleError('NOT_A_MEMBER', 'Member not found');

    if (membership.role === ORG_OWNER_ROLE) {
      requireOwnerStanding(actor, 'remove an owner');
      const owners = await tx.orgMembership.count({ where: { orgId, role: ORG_OWNER_ROLE } });
      if (owners <= 1) {
        throw new OrgLifecycleError(
          'LAST_OWNER',
          'Cannot remove the last owner. Make another member an owner first.'
        );
      }
    }

    await tx.orgMembership.delete({ where: { orgId_userId: { orgId, userId } } });
  }, SERIALIZABLE);

  // Outside the transaction: `revokeUserSessions` is bound to the shared
  // client. A membership deleted and sessions still standing is safe — the
  // guard refuses them at the next request — where the reverse would not be.
  const revokedSessions = await revokeUserSessions({
    userId,
    activeOrgId: orgId,
    reason: 'removed from org',
  });

  logger.info('Org member removed', { orgId, userId, revokedSessions });
  return { revokedSessions };
}

/**
 * Re-apply the install-org role rule after a platform-role change (ruling a
 * on the feature: the install org's OWNER set follows the platform-admin
 * set).
 *
 * An upsert, so a user whose install membership is missing — the signup
 * hook's write failed, or a fork created the row some other way — is healed
 * by the same call rather than left for `activeOrgForSession` to notice at
 * their next sign-in. Takes the user AS UPDATED, since the rule reads the
 * role the row now carries; `users/[id]` PATCH runs it in the transaction
 * that writes the role, so the two never disagree.
 */
export async function syncInstallMembershipRole(
  user: { id: string; role: string | null; accountType: string | null },
  db: Pick<PrismaClient, 'orgMembership' | 'user' | 'org' | '$executeRaw'> = prisma
): Promise<MembershipRecord> {
  // A surviving signup record is paid first (t-838): the floor written alone
  // would stop the sign-in heal ever placing them in the org that invited them.
  // Its setup runs after the response, by when a caller's transaction has
  // committed.
  setUpHealedSignupOrg(await healSignupRecord(user.id, db), user.id);
  const { role } = initialMembershipFor(user);
  const membership = await db.orgMembership.upsert({
    where: { orgId_userId: { orgId: INSTALL_ORG_ID, userId: user.id } },
    update: { role },
    create: { orgId: INSTALL_ORG_ID, userId: user.id, role },
    select: membershipSelect,
  });
  logger.info('Install-org role synced from platform role', { userId: user.id, role });
  return membership;
}

/**
 * The `resource` resolver every `/api/v1/orgs/[id]/**` route hands the
 * authorization policy: `{ kind: 'org', id, orgId: id }` for an org that
 * exists, `null` — which the guard refuses — for one that does not or for a
 * malformed segment. The row carries no `ownerId` on purpose (ownership is a
 * membership role), so the policy answers it as the org's own row: its
 * OWNER/ADMIN while acting in it, or a platform admin. Selects one column
 * and keys off the URL only — it runs before the policy decides, for any
 * authenticated caller.
 */
export async function resolveOrgResource(
  params: unknown,
  db: Pick<PrismaClient, 'org'> = prisma
): Promise<{ kind: 'org'; id: string; orgId: string } | null> {
  const parsed = orgIdParamSchema.safeParse(params);
  if (!parsed.success) return null;
  const { id } = parsed.data;
  const org = await db.org.findUnique({ where: { id }, select: { id: true } });
  return org ? { kind: 'org', id, orgId: id } : null;
}
