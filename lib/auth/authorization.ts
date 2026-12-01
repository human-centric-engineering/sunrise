/**
 * The authorization policy — one decision, three faces, one seam.
 *
 * Sunrise consults this policy in exactly four places: `withAdminAuth` and
 * `withAuth` (both in `lib/auth/guards.ts`), `app/admin/layout.tsx`, and
 * `components/maintenance-wrapper.tsx` — the last being the maintenance-mode
 * bypass, which is an access decision rather than a piece of chrome, because
 * getting past that page reaches the whole site.
 *
 * **Three of those four ask `canAdminister`** — `withAdminAuth`, the admin
 * layout and the maintenance bypass — and `withAuth` asks `canRead` to admit or
 * refuse. Do not read "four chokepoints" as "four places the administer decision
 * is made": a fork replacing `canAdminister` alone changes nothing about a
 * `withAuth` route.
 *
 * **But `canRead` is no longer only `withAuth`'s question.** Both guards ask it
 * — once per kind, every request — to fill `session.unattributedReads`
 * (`lib/auth/orphan-reads.ts`). Those calls decide nothing about admission; they
 * answer "may this caller read rows nobody owns?" for the handler. So a fork
 * overriding `canRead` alone still admits every admin its `canAdminister` admits,
 * and now also changes what every admin route's handler is told about ownerless
 * rows. The two effects are worth keeping apart when reading an override.
 *
 * Until this module existed each of them *answered* the
 * question inline, with a role predicate in the guard body. That made the
 * chokepoint real and the decision unreachable: a fork needing "admin of this
 * org, not of the platform" (#366) or "only the questionnaires I created"
 * (#367) had to shadow `lib/auth/guards.ts` or edit every call site behind it:
 * 262 `withAdminAuth` handlers across 190 files, 257 of them under
 * `/api/v1/admin`, plus 23 `withAuth` handlers. Extracting the answer costs
 * those forks nothing at the call sites, because the chokepoint was already
 * there.
 *
 * ## The three faces
 *
 * - {@link AuthorizationPolicy.canAdminister} — "may this principal use an
 *   admin surface?", optionally about one resource. The face `withAdminAuth`
 *   and the admin layout call.
 * - {@link AuthorizationPolicy.canRead} — "may this principal read what this
 *   {@link ReadTarget} names?" A boolean about one of three states: a subject,
 *   a row with no owner, or a route that named nothing. The states are a union
 *   rather than a nullable id because collapsing them is a silent allow — see
 *   {@link ReadTarget} for the three occasions that cost. The ownerless arm also
 *   carries **which** ownerless question is being asked ({@link
 *   UnattributedQuestion}): one specific row a resolver could not attribute, or
 *   the capability question `lib/auth/orphan-reads.ts` asks before a handler
 *   builds a query. The default policy answers both alike and only diagnoses the
 *   first.
 * - {@link AuthorizationPolicy.subjectScope} — the same predicate as a Prisma
 *   `where` fragment: *which* subjects may this principal see? The list face.
 *   **Both guards call it**, and hand the answer to the handler as
 *   `session.subjectFilter`; the guards also use it to decide whether the route
 *   owed an ownership decision at all (`RouteOwnership` in
 *   `lib/auth/guards.ts`). Not on every request — only where the answer can be
 *   used, which is a route that declared no `ownership` or one that declared
 *   `{ decidedBy: 'policy' }`. No core list endpoint *narrows* by it, because a
 *   single-tenant install has one class of admin and nothing to narrow to — it
 *   ships for the fork whose `AND`-it-into-the-query code needs it, and because
 *   shipping it later would mean shipping `canRead` without the thing that keeps
 *   it honest.
 *
 * And one optional face outside the decision above:
 * {@link AuthorizationPolicy.canUseMcpKey} — "may this person keep using an MCP
 * key in this org?" (#1403). Left out, the MCP transport asks the admin mint
 * route's `canAdminister` question instead.
 *
 * **The last two are one rule wearing two shapes, and they must agree.** A
 * single-row read that permits and a list query that hides — or worse, the
 * reverse — is the defect Daybreak's review of this contract actually caught, so
 * {@link checkAuthorizationParity} exists to fail on it, and a fork that
 * overrides one face is expected to run it over their own policy.
 *
 * ## Shape decisions, and why they are locked in now
 *
 * **Async from day one.** Every face returns a `Promise`, and today's default
 * body needs none of it. The org input (§106) requires a membership lookup, and
 * converting a synchronous seam to an asynchronous one later is a sweep of
 * every caller — the exact churn a seam exists to avoid. This is the same call
 * Daybreak made fork-first in July, for the same reason.
 *
 * **`scope` is an open struct.** `{ ownership?, tier?, requires?, org? }`,
 * every member optional, `{}` meaning "the default view". #367 supplies
 * `ownership`, #366 supplies `tier`, §135 supplies `requires`, §106 supplies
 * `org` — each without changing a signature. The guards populate `org` (the
 * entered org), `tier` (`'org'` on a surface that declares it, §111 t-810 —
 * see `lib/auth/admin-tier.ts`) and `requires` (the switch such a surface
 * needs, t-1034); `ownership` is still carried for the fork whose policy
 * branches on it.
 *
 * **`subjectScope` returns `{}` for the unrestricted case, not a wildcard.**
 * `{ userId }` narrows to one subject; `{}` — no `userId` key at all — is every
 * subject. So widening a policy later is *dropping a key*, not rewriting the
 * callers that `AND` the fragment into their queries.
 *
 * ## What a failure does
 *
 * Every path here **fails closed**, and that is a deliberate outage rather than
 * a degradation:
 *
 * - A policy method that throws denies, and is logged. A restriction that
 *   cannot be evaluated must not be read as permission.
 * - A fork's registration that throws puts the install into
 *   {@link SAFE_MODE_POLICY} for the life of the process: nobody administers
 *   anything, and every declared read narrows to the reader's own rows.
 *
 * The rolled-back alternative — quietly falling back to Sunrise's default —
 * looks kinder and is worse. A fork's policy typically *narrows* the platform
 * default (an org admin must not see another org's rows), so silently using the
 * default in its place hands whoever the fork made `ADMIN` the whole install,
 * under a log line that says the feature is disabled. Safe mode is loud, and it
 * is fixed by fixing `lib/app/authorization.ts` and redeploying.
 *
 * Note what safe mode does NOT deny: a read with **no declared subject**. Almost
 * every core route declares none, so denying those would take the whole
 * application down over an authorization seam most of them do not use. Safe mode
 * refuses what it was asked about, not what it was not asked about — and
 * `app/api/v1/users/[id]` (GET), the one core route that does declare a
 * resource, IS refused, which is the point of it declaring one.
 *
 * @see lib/app/authorization.ts — the fork-owned scaffold
 * @see lib/auth/guards.ts — `withAuth` / `withAdminAuth`, two of the four chokepoints
 * @see app/admin/layout.tsx — the third
 * @see components/maintenance-wrapper.tsx — the fourth
 * @see .context/auth/authorization.md — the guide: the three inputs, the
 *   owner-scoped list recipe, and the read paths not yet behind this seam
 * @see .context/architecture/multi-tenancy-design.md — principle 7, and the Q6 ruling on `admin` keys
 */

import { logger } from '@/lib/logging';
import { isPlatformAdmin } from '@/lib/auth/roles';
import { hasScope } from '@/lib/auth/api-key-scopes';
import { orgAdministers } from '@/lib/tenancy/roles';
import { isMultiTenant } from '@/lib/tenancy/context';
import { createAppInitGate } from '@/lib/fork-init';
import { initAppAuthorizationPolicy } from '@/lib/app/authorization';
import { namedAdminTier } from '@/lib/auth/org-tier-admin-pages';
import { membershipGrantHolds } from '@/lib/tenancy/tier-grants';
import { orgHasSwitch } from '@/lib/tenancy/entitlements';

/**
 * The ownership axis of #367: over whose data, within one tenant.
 *
 * Carried, not branched on, by the default policy — Sunrise has no team model,
 * and the grouping one sits below the org is fork-owned by design.
 */
export type Ownership = 'own' | 'team' | 'all';

/**
 * The open, structured scope carried through every face.
 *
 * Every member is optional and `{}` is the default view, so a new axis is an
 * added key rather than a changed signature. The three that are already spoken
 * for are named below; a fork may read keys of its own off the same object,
 * which is what "open" means here.
 */
export interface AuthorizationScope {
  /** #367's ownership input. Absent ⇒ the policy's own default. */
  ownership?: Ownership;
  /**
   * #366's tier input — which admin tier the surface being used belongs to.
   *
   * Absent ⇒ the platform tier: every surface that has not declared one. Core
   * passes `'org'` (`AdminTier`, `lib/auth/admin-tier.ts`) from a route
   * declared `withAdminAuth(…, { tier: 'org' })` and from the admin layout on
   * a page listed in `ORG_TIER_ADMIN_PAGES`, and a fork's named tier
   * (`registerAdminTier()`, t-999) from a surface declared for it. Typed
   * `string` rather than `AdminTier` so a fork's policy may answer tiers of
   * its own; a policy that ignores this key admits nobody new, which is the
   * safe failure.
   */
  tier?: string;
  /**
   * §135's switch input (t-1034): the entitlement switch the surface being
   * used requires, by key (`lib/tenancy/entitlements.ts`).
   *
   * Absent ⇒ the surface requires none, and the policy answers as it did
   * before switches existed. Passed only beside a `tier`: the guard from a
   * route declared `withAdminAuth(…, { tier, requires })`, the admin layout
   * from a page registered with `{ requires }`, and the layout's reach from
   * each registered switch, for the sidebar and the gate. The default policy
   * refuses an org admin or tier holder whose org lacks it, and does not
   * limit a platform admin. A policy that ignores this key opens surfaces to
   * orgs that lack the switch, so a fork's own policy should read it.
   */
  requires?: string;
  /** §106's org input. Absent ⇒ no org in context. */
  org?: string;
}

/**
 * Who is asking, and with what credential.
 *
 * Structurally compatible with `AuthSession['user']` on the fields it names, so
 * a guard builds one without a conversion layer — but deliberately its own
 * type, because the policy must also describe an **API-key** caller, which is
 * not a user session and whose standing comes from the key's scopes rather than
 * from the user's role.
 */
export interface AuthorizationPrincipal {
  /** The user the request acts as. */
  userId: string;
  /** The user's platform role as stored. See `lib/auth/roles.ts`. */
  role?: string | null;
  /**
   * How the request authenticated. A `'session'` is the full user; an
   * `'api-key'` is a credential deliberately narrower than its owner, and the
   * distinction is load-bearing — see `scopes`.
   */
  credential: 'session' | 'api-key';
  /**
   * Scopes the API key carries. Absent for a browser session.
   *
   * The default policy reads this as well as the owner's role for a key
   * caller: an `admin`-scoped key administers only while its owner is a
   * platform admin (#746), so demoting the owner stops the key and re-promoting
   * them restores it. The scope is cross-tenant by construction, which is why
   * the design record pins it as **platform-only** (Q6) and why minting one
   * requires a platform admin with a browser session.
   */
  scopes?: readonly string[];
  /**
   * The org this request acts for (§106), when the guard entered one — the
   * session's active org, the key's org, or the verified resolver header.
   * Absent for a platform credential (an `admin` key) and for a principal
   * built outside the guards. **Told, not sniffed**: the policy reads the
   * caller's org facts from here and never from the tenant context, so it is
   * testable with a plain object and correct for a caller holding a principal
   * but no context (the feature's journal decision).
   */
  orgId?: string;
  /**
   * The caller's role in `orgId` — `OWNER` / `ADMIN` / `MEMBER` from
   * `lib/tenancy/roles.ts` — or `null` when they hold none. Absent when
   * `orgId` is.
   */
  orgRole?: string | null;
}

/**
 * What the request is acting on, when the route said.
 *
 * Every member is optional, and `null` (rather than an empty object) is what a
 * guard passes when no `resource` resolver was supplied — "this route did not
 * say" and "this route said nothing about it" are different answers, and a
 * fork's policy may reasonably refuse the first.
 *
 * Open, like {@link AuthorizationScope}: a fork's resolver may attach keys of
 * its own for its own policy to read.
 */
export interface AuthorizationResource {
  /** A stable kind name, e.g. `'agent'`. Fork-defined; core sets none. */
  kind?: string;
  /** The row id, when the route resolved one. */
  id?: string;
  /** The user who owns or created it — #367's ownership input. */
  ownerId?: string;
  /** The org it belongs to — §106's input. */
  orgId?: string;
}

/**
 * A Prisma `where` fragment naming the subjects a principal may see.
 *
 * `{ userId }` narrows to one; `{}` is every subject. The absent-key form is
 * what makes widening later a deletion rather than a rewrite of every caller
 * that `AND`s this into a query.
 */
export interface SubjectFilter {
  userId?: string;
}

/**
 * Which of the two ownerless questions an `'unattributed'` target is asking.
 *
 * The arm answers both, and a policy that treats them alike can ignore this
 * field — the built-in policies do. It exists because the *diagnostic* cannot
 * treat them alike: one of the two can be a misconfigured resolver and the other
 * structurally cannot.
 */
export type UnattributedQuestion =
  /**
   * A resolver named one specific row and it has no owner. Produced by
   * {@link readTargetFor}, so it carries whatever the resolver returned —
   * usually an `id`.
   *
   * This is the arm the default policy's diagnostic is written for: an
   * `ownerId` the resolver could have supplied and did not is a real
   * misconfiguration, and a fork wants to hear about it once.
   */
  | 'this-row'
  /**
   * No row was resolved. The caller is asking whether rows of this `kind` that
   * nobody owns are readable **at all**, before it builds a query — the
   * capability question {@link readUnattributedKind} exists for.
   *
   * Nothing is misconfigured here, so nothing is warned about. The resource
   * carries a `kind` and nothing else, because there is no row to describe.
   */
  | 'any-row-of-this-kind';

/**
 * What a request is asking to read — a **total** answer, so that "we could not
 * determine this" can never be spelled the same way as "there is nothing to
 * check".
 *
 * This union is the shape it is because the alternative kept failing. `canRead`
 * used to take `subject: string | null`, and every state that was not a user id
 * arrived as `null`: a route with no resolver, a resolver that returned nothing,
 * and a row with no owner. The first should permit, the other two should not,
 * and the natural line to write — `subject === null || subject === viewer.userId`
 * — permits all three. That mistake was made three times inside a single branch,
 * twice by the author of this module while a reviewer was pointing at it, and
 * once in this file's own documentation example. A comment was not going to hold
 * it, so the type does: a `switch` that misses an arm returns `undefined`, which
 * does not satisfy `Promise<boolean>`, and the fork's build fails.
 *
 * Build one with {@link readTargetFor} (from a resolved resource),
 * {@link readSubject} (from a user id you already hold) or
 * {@link readUnattributedKind} (to ask about a kind rather than a row).
 */
export type ReadTarget =
  /**
   * The route named no resource. It is not making a claim a policy can narrow,
   * and it is what every Sunrise route does today — which is why wiring this
   * seam changed no behaviour. The one arm that permits by default.
   */
  | { kind: 'nothing' }
  /**
   * Nobody owns what is being asked about: an org-owned row, or a nullable
   * `createdBy` on a `SetNull` model, which `CLAUDE.md` mandates for retained
   * config and audit models — so this is a common shape, not an exotic one.
   * Answer it deliberately; it is the arm that used to be invisible.
   *
   * `asking` says **which** ownerless question this is, because there are two
   * and they are not the same question — see {@link UnattributedQuestion}. A
   * policy that answers them alike simply ignores the field, which is what the
   * default and safe-mode policies do.
   */
  | { kind: 'unattributed'; asking: UnattributedQuestion; resource: AuthorizationResource }
  /**
   * The route named a subject: `userId` owns what is being read. The only arm
   * in the parity relation with {@link AuthorizationPolicy.subjectScope}.
   */
  | { kind: 'subject'; userId: string; resource: AuthorizationResource | null };

/**
 * The one place a resolved resource becomes a {@link ReadTarget}.
 *
 * One named mapping rather than the same `?? null` at each call site: that
 * duplication is how the guards drifted apart in the first place, with
 * `withAdminAuth` passing a whole resource and `withAuth` passing one field of
 * it.
 */
export function readTargetFor(resource: AuthorizationResource | null): ReadTarget {
  if (resource === null) return { kind: 'nothing' };
  if (resource.ownerId === undefined) return { kind: 'unattributed', asking: 'this-row', resource };
  return { kind: 'subject', userId: resource.ownerId, resource };
}

/** A {@link ReadTarget} for a user id you already hold, with no resource behind it. */
export function readSubject(
  userId: string,
  resource: AuthorizationResource | null = null
): ReadTarget {
  return { kind: 'subject', userId, resource };
}

/**
 * A {@link ReadTarget} asking whether rows of `kind` that nobody owns are
 * readable at all — no row, no resolver, nothing to attribute.
 *
 * The capability half of the `'unattributed'` arm. Prefer
 * `lib/auth/orphan-reads.ts`, which is where this question is asked from in
 * practice and which is what the guards precompute; this builder exists so the
 * shape is constructed in one place rather than spelled at the call sites, for
 * the same reason {@link readTargetFor} does.
 */
export function readUnattributedKind(kind: string): ReadTarget {
  return { kind: 'unattributed', asking: 'any-row-of-this-kind', resource: { kind } };
}

/**
 * The policy. A fork registers a complete one — all three faces, plus the
 * optional `canUseMcpKey` when it needs it — from `lib/app/authorization.ts`.
 *
 * **Complete, not partial, and that is the point.** `canRead` and
 * `subjectScope` are two shapes of one rule; a merge-over-the-default form
 * would make "override one, forget the other" a one-line mistake with no
 * symptom on the row-level path. Spread the default when you only mean to
 * change one face, so the copy is visible at your call site:
 *
 * ```ts
 * registerAuthorizationPolicy({
 *   ...DEFAULT_AUTHORIZATION_POLICY,
 *   canAdminister: async (viewer) => isOrgAdmin(viewer),
 * });
 * ```
 */
export interface AuthorizationPolicy {
  /**
   * May `viewer` use an admin surface? `resource` is `null` unless the route
   * supplied a `resource` resolver.
   *
   * Called on **every** guarded admin request and on every render of the admin
   * layout, so keep it cheap or cache what it looks up.
   */
  canAdminister(
    viewer: AuthorizationPrincipal,
    resource: AuthorizationResource | null,
    scope: AuthorizationScope
  ): Promise<boolean>;

  /**
   * May `viewer` read what {@link ReadTarget} names?
   *
   * `target` is a discriminated union with three arms and **you must answer all
   * of them** — that is enforced by the compiler, not by this comment. Only the
   * `'subject'` arm is in the parity relation with {@link subjectScope}:
   * `canRead(v, readSubject(s))` must agree with "`subjectScope(v)` selects
   * `s`" for every `s`. The other two arms are not subjects, so they are
   * outside the relation and answered on their own terms. See
   * {@link checkAuthorizationParity}.
   *
   * ```ts
   * canRead: async (viewer, target) => {
   *   switch (target.kind) {
   *     case 'nothing':      return true;                          // route named nothing
   *     case 'unattributed': return false;                         // nobody owns it
   *     case 'subject':      return target.userId === viewer.userId;
   *   }
   * }
   * ```
   */
  canRead(
    viewer: AuthorizationPrincipal,
    target: ReadTarget,
    scope: AuthorizationScope
  ): Promise<boolean>;

  /** Which subjects may `viewer` see? The list face of {@link canRead}. */
  subjectScope(viewer: AuthorizationPrincipal, scope: AuthorizationScope): Promise<SubjectFilter>;

  /**
   * May `viewer` keep using an MCP key that acts for them in `scope.org`?
   * **Optional** (#1403).
   *
   * Every MCP call runs as the key's creator, so the transport asks this of
   * the creator on every request, and key rotation asks it of the creator and
   * of the admin rotating. Membership is checked first and cannot be widened
   * here: a person who is not a member of the org is refused before this is
   * asked.
   *
   * Leave it out and the question is the one core's admin mint route asks
   * (`MCP_KEY_MINT_ROUTE`, through {@link canAdminister}): a key works while
   * its creator could still mint it there. Answer it when your app lets people
   * make keys somewhere else, such as its own settings route, under a rule
   * that is not "may reach core's admin console". Narrowing `canAdminister`
   * to keep customers out of the admin console then no longer stops the keys
   * your own route minted for them.
   *
   * `viewer` is built as the guard builds it for that person's own session
   * (`credential: 'session'`), with the org facts for `scope.org`, and the
   * question is asked inside that org with the tenant context's source set to
   * `'mcp-key'`. Runs on the MCP hot path: cache what you look up. Throwing
   * refuses the key, and safe mode refuses every key.
   */
  canUseMcpKey?(viewer: AuthorizationPrincipal, scope: AuthorizationScope): Promise<boolean>;
}

/**
 * Resource kinds already warned about, so the ownerless-resource arm below does
 * not log once per request.
 *
 * That arm is a fork's STEADY STATE, not a misconfiguration they are about to
 * fix: a resolver on an org-owned model returns an ownerless resource every
 * time, so an unlatched warn would be one line per request forever on exactly
 * the hot route the arm exists for. Bounded by the number of distinct `kind`
 * values a fork declares, which is a handful.
 */
const warnedOwnerlessKinds = new Set<string>();

/** Test-only: re-arm the once-per-kind ownerless-resource warning. */
export function __resetOwnerlessWarningsForTests(): void {
  warnedOwnerlessKinds.clear();
}

/**
 * Tell a fork, once per kind, that its resolver named a row nobody owns.
 *
 * **Only for `asking: 'this-row'`.** The other question — "may this caller read
 * unowned rows of this kind at all?" — reaches the same arm and is not a
 * misconfiguration: nothing resolved a row, so there is no `ownerId` anyone
 * failed to supply. Warning on it told every install to go and fix a resolver
 * that does not exist, once per kind, on a line whose suggested fix was
 * impossible to apply.
 *
 * Narrowing the warning to resources carrying an `id` was tried instead and
 * reverted: a resolver that returns a kind with no id is exactly the
 * misconfiguration the diagnostic is for, and suppressing it would trade a real
 * warning for a cosmetic one. The question being asked is the thing that
 * differs, so the question is what the arm carries.
 */
function warnOnceAboutUnattributed(resource: AuthorizationResource): void {
  const kind = resource.kind ?? '(unnamed kind)';
  if (warnedOwnerlessKinds.has(kind)) return;
  warnedOwnerlessKinds.add(kind);
  logger.warn(
    'authorization: a route named a resource with no ownerId — denying non-admins (logged once per kind)',
    {
      kind,
      fix: 'Sunrise\u2019s default policy cannot attribute an ownerless row to anyone. Either give the resolver an `ownerId`, or answer the `unattributed` arm in your own `canRead`.',
    }
  );
}

/**
 * Whether this principal administers the whole install.
 *
 * The one place the platform-admin question is answered, so the default
 * policy's three faces agree **by construction** rather than by three
 * independent bodies that happen to match today. The parity checker would catch
 * a divergence here; not writing one is better.
 */
function administersEverything(viewer: AuthorizationPrincipal): boolean {
  // An API-key caller needs both: the key's `admin` scope (a key is narrower
  // than its owner) and an owner who is still a platform admin (#746). The
  // owner's role is read per request, so a demotion stops the key at once.
  if (viewer.credential === 'api-key') {
    return hasScope([...(viewer.scopes ?? [])], 'admin') && isPlatformAdmin(viewer);
  }
  return isPlatformAdmin(viewer);
}

/**
 * Whether this principal administers the org a resource belongs to (§106).
 *
 * The org arm of the default policy, and everything it does NOT grant is the
 * point: an org OWNER/ADMIN administers rows that carry THEIR org and nothing
 * else. A `null` resource, or one without an `orgId`, grants nothing — those
 * are the platform-ops surfaces (every core admin route: no core admin
 * resolver names an org until §107), which stay platform-only: the control-
 * plane split in the tenancy playbook. And both sides must be present:
 * `resource.orgId === viewer.orgId` with both `undefined` is `true`, which is
 * the trap the fork seam's docblock warns about, so the comparison is guarded
 * on the resource side explicitly. And it is a **session** grant: an API-key
 * principal never takes this arm, whatever org role the entry projected
 * onto it — a key's standing is its scopes, and `administersEverything` is
 * where those are read.
 *
 * The core routes that DO name an org are the org members routes
 * (`app/api/v1/orgs/[id]/members/**`, §106 t-672): `{ kind: 'org', id,
 * orgId }`, no `ownerId`, so this arm is what admits an org's own OWNER/ADMIN
 * to its roster while they act in it. Byte-identical at `single` still, by
 * construction and by test: on the install org the OWNER set is the
 * platform-admin set (the install-org role follows the platform role), so
 * this arm admits exactly whom `administersEverything` admits there; on every
 * other core route no resource carries an org, and `authorization.test.ts`
 * asserts every existing case answers the same with and without org facts on
 * the principal.
 */
function administersOrgOf(
  viewer: AuthorizationPrincipal,
  resource: AuthorizationResource | null
): boolean {
  // A credential is narrower than its owner (#542), and none of the API-key
  // scopes mean "administer the org": `enterApiKeyOrg` projects the OWNER's
  // platform role onto a key at `single`, so without this a `chat` key
  // minted by a platform admin would read the install org's roster where the
  // same key is refused every admin route. An `admin` key is already admitted
  // by `administersEverything`; any other key gets no org-level grant until
  // a scope for it exists.
  if (viewer.credential === 'api-key') return false;
  if (!resource?.orgId || !viewer.orgId) return false;
  return resource.orgId === viewer.orgId && orgAdministers(viewer.orgRole);
}

/**
 * Whether this principal may use an org-tier admin surface (§111 t-810), or
 * one declared for a fork's named tier (t-999).
 *
 * The tier arm: a surface that declared `tier: 'org'` is the customer's, and
 * an org OWNER/ADMIN of the org the request entered may use it. A surface
 * declared for a named tier is the customer's too, and narrower: the org's
 * OWNER/ADMIN use it as they use an `'org'` one (the owner's ruling on t-999,
 * so moving a page from `'org'` to a named tier only adds people), and so does
 * whoever the fork's `holds()` says holds that tier in the entered org.
 * Everything it leaves out is deliberate:
 *
 * - **No tier, no grant.** An undeclared surface is the platform's, so the
 *   arm answers nothing for one — every core admin surface until §111 opens
 *   them, and every fork surface until the fork does. **A named tier nobody
 *   registered grants nothing either**, to anyone: a misspelt tier is a
 *   surface that stays shut, not one that opens to every org admin.
 * - **A holder reaches their tier and nothing else.** `holds()` is asked about
 *   the tier the surface declared, and only for a named one: never for
 *   `'org'`, so holding a named tier opens no `'org'` surface, and never for
 *   another named tier's surface.
 * - **A session grant**, as `administersOrgOf` is: an API key's standing is
 *   its scopes, and no scope means "administer an org". `withAdminAuth`'s floor
 *   refuses a non-`admin` key before the policy is asked, so this is the
 *   policy agreeing with the guard when called directly, not the only check.
 * - **The entered org only.** `viewer.orgId` is the org the guard entered and
 *   verified, and `viewer.orgRole` the caller's role in it — told, not
 *   sniffed. A principal with no org facts takes nothing here, so `holds()`
 *   is never asked about one.
 * - **Not over another org's row.** A route's resolver may name a resource;
 *   one carrying an `orgId` other than the entered org's is refused here
 *   whatever the tier says. A resource with no `orgId` (a row the resolver
 *   could not place in an org, or one owned by a user) is the route's
 *   ownership decision to narrow, as on any route that admits a narrowed
 *   caller — the guard demands one.
 *
 * - **`multi` only.** An org-tier surface is safe to hand an org admin because
 *   the handler runs in their org and row isolation bounds what it reads to
 *   that org (§107). At `single` nothing bounds it: the org is a label, the
 *   rows are the install's, and a session can still act in a non-install org
 *   it owns (`POST /api/v1/orgs/switch` is not mode-gated). Admitting that
 *   owner would hand them every row of every org-tier surface. So at `single`
 *   the arm admits nobody, and the console is the platform admin's alone, as
 *   it always was. This reads the install's mode, not a fact about the
 *   caller, which is why it is looked up rather than told.
 *
 * A `holds()` that throws is a no, logged with the tier, rather than a throw
 * out of the policy: one fork lookup failing should refuse that one viewer,
 * not read as the whole policy failing.
 */
async function administersOrgTier(
  viewer: AuthorizationPrincipal,
  resource: AuthorizationResource | null,
  scope: AuthorizationScope
): Promise<boolean> {
  const tier = scope.tier;
  if (tier === undefined) return false;
  const named = tier === 'org' ? undefined : namedAdminTier(tier);
  if (tier !== 'org' && named === undefined) return false;
  if (!isMultiTenant()) return false;
  if (viewer.credential === 'api-key') return false;
  if (!viewer.orgId) return false;
  // A resource that names an org must name theirs. The tier opens a SURFACE
  // to the org's admins, not every row a resolver on it can name: without
  // this, `/orgs/[id]`-shaped routes would admit an admin of org A to org
  // B's row by URL, on a model row isolation may not cover.
  if (resource?.orgId !== undefined && resource.orgId !== viewer.orgId) return false;
  if (orgAdministers(viewer.orgRole)) return true;
  if (named === undefined) return false;
  try {
    // A copy, frozen: the fork's predicate reads the principal and must not
    // change what the guard goes on to hand the handler. Shallow, which is
    // enough here: the principal's one nested value is an API key's
    // `scopes`, and a key never reaches this line (refused above).
    const orgId = viewer.orgId;
    const frozen = Object.freeze({ ...viewer, orgId });
    // A tier the app registered without a holds() is held by the grant
    // (t-1123): a MEMBER whose membership's grant lists it.
    const holds = named.holds
      ? await named.holds(frozen)
      : await membershipGrantHolds(frozen, tier);
    return holds === true;
  } catch (error) {
    logger.error(
      'authorization: a named admin tier could not say who holds it, so it admits nobody',
      {
        tier,
        userId: viewer.userId,
        error: error instanceof Error ? error.message : String(error),
      }
    );
    return false;
  }
}

/**
 * Whether the org this principal acts in has the switch the surface requires
 * (§135 t-1034). True when the surface requires none, so a surface that
 * declares no `requires` answers exactly as before. Asked only of a caller
 * the org or tier arm already admitted: a platform admin is not limited by
 * switches (the planning ruling), and nobody else gets this far. A principal
 * with no org has no switches. A failed read refuses and is logged here, as
 * the entitlement read it is: let through, it would reach `canAdminister`'s
 * catch and be logged as a broken policy, sending an operator to
 * `lib/app/authorization.ts` over a database blip.
 */
async function orgHasRequiredSwitch(
  viewer: AuthorizationPrincipal,
  scope: AuthorizationScope
): Promise<boolean> {
  if (scope.requires === undefined) return true;
  if (!viewer.orgId) return false;
  try {
    return await orgHasSwitch(viewer.orgId, scope.requires);
  } catch (error) {
    logger.error("authorization: could not read the org's switches; refusing", {
      orgId: viewer.orgId,
      requires: scope.requires,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * Sunrise's own policy: what the guards did before this module existed, plus
 * the org arm (§106), the tier arm (§111, with named tiers from t-999) and the
 * switch a surface requires (§135 t-1034), which narrows the two org arms.
 *
 * Platform admin administers everything and reads everyone; an org
 * OWNER/ADMIN administers the org-tier surfaces of the org they act in (see
 * `administersOrgTier`), administers what carries their org, and reads the OWNERLESS rows
 * that carry it; everyone else reads themselves. The `'subject'` arm is
 * deliberately unchanged for an org admin — a row another member owns is not
 * theirs to read through `canRead` until `subjectScope` can express "rows in
 * my org" (§107), because the two faces must agree
 * ({@link checkAuthorizationParity}) and a `SubjectFilter` today names one
 * user or everyone. So an org admin may `canAdminister` an org row another
 * member owns while `canRead` refuses it: the two faces answer different
 * questions on that row, and the narrower one wins on the read path.
 * Exported so a fork can spread it and replace one face — see
 * {@link AuthorizationPolicy}.
 */
export const DEFAULT_AUTHORIZATION_POLICY: AuthorizationPolicy = {
  canAdminister: async (viewer, resource, scope) =>
    administersEverything(viewer) ||
    ((administersOrgOf(viewer, resource) || (await administersOrgTier(viewer, resource, scope))) &&
      (await orgHasRequiredSwitch(viewer, scope))),

  canRead: (viewer, target) => {
    switch (target.kind) {
      case 'nothing':
        // The route named nothing, so there is no claim for this policy to
        // narrow. Every core `withAuth` route but `app/api/v1/users/[id]` (GET)
        // takes this arm, which is why wiring the seam changed no behaviour on
        // any of them.
        return Promise.resolve(true);

      case 'unattributed':
        // A row this policy cannot attribute to anyone. Permitting it would let
        // every caller through while the diff, and the log, still showed a
        // policy being consulted — an allow wearing the costume of a check. So
        // the default narrows to platform staff and says so.
        //
        // Except (§106) a row that carries an org: that is not "nobody's", it is
        // the org's, and its OWNER/ADMIN may read it. Answered BEFORE the
        // diagnostic below, because an org resource with no `ownerId` is a
        // fork's steady state, not a misconfigured resolver. Only the `this-row`
        // question can say which org; the capability question
        // (`any-row-of-this-kind`) names no row, and admitting an org admin to
        // it would hand them every org's ownerless rows of that kind until
        // §107 scopes those queries by org — so it stays platform-only.
        if (target.asking === 'this-row' && administersOrgOf(viewer, target.resource)) {
          return Promise.resolve(true);
        }
        //
        // Same answer for both questions, deliberately: whether the caller may
        // read ownerless rows of a kind is the same question as whether they may
        // read one. Only the diagnostic differs, because only one of the two can
        // be a misconfigured resolver.
        if (target.asking === 'this-row') warnOnceAboutUnattributed(target.resource);
        return Promise.resolve(administersEverything(viewer));

      case 'subject':
        return Promise.resolve(target.userId === viewer.userId || administersEverything(viewer));
    }
  },

  subjectScope: (viewer) =>
    Promise.resolve(administersEverything(viewer) ? {} : { userId: viewer.userId }),
};

/**
 * What the install runs on when a fork's registration threw.
 *
 * The strictest coherent policy: nobody administers, every declared read is
 * self-only, and the two read faces still agree so the parity relation holds in
 * the failure state too. See the module header for why this is not a fallback
 * to {@link DEFAULT_AUTHORIZATION_POLICY}.
 */
export const SAFE_MODE_POLICY: AuthorizationPolicy = {
  canAdminister: () => Promise.resolve(false),
  canRead: (viewer, target) => {
    switch (target.kind) {
      case 'nothing':
        // Safe mode refuses what it WAS asked about. A route that named nothing
        // asked nothing — and all but one core route take this arm, so denying
        // it would take the whole application down over a seam most of them do
        // not use. The one that does name a resource IS refused.
        return Promise.resolve(true);
      case 'unattributed':
        return Promise.resolve(false);
      case 'subject':
        return Promise.resolve(target.userId === viewer.userId);
    }
  },
  subjectScope: (viewer) => Promise.resolve({ userId: viewer.userId }),
  // Answered here, not left to the mint route's `canAdminister` (which also
  // refuses), so safe mode's answer does not depend on how the fallback is
  // built.
  canUseMcpKey: () => Promise.resolve(false),
};

/** The fork's policy, once registered. */
let appPolicy: AuthorizationPolicy | null = null;

/**
 * Latched when the fork's registration threw. Separate from the gate's own
 * verdict because the gate rolls back to "no policy", which is indistinguishable
 * from "this fork registered none" — and those two must not be treated alike.
 */
let registrationFailed = false;

/**
 * Register the app's authorization policy. One policy, registered once.
 *
 * Re-registering the same object is a no-op; a different one throws rather than
 * silently replacing, because two policies in a tree means one of them is not
 * running and there is no way to tell which from the outside. Changing your
 * registration means restarting the dev server.
 *
 * @throws if a different policy is already registered.
 */
export function registerAuthorizationPolicy(policy: AuthorizationPolicy): void {
  if (appPolicy && appPolicy !== policy) {
    throw new Error(
      'registerAuthorizationPolicy: a different policy is already registered. ' +
        'Authorization is a single policy — compose your conditions inside one ' +
        'object rather than registering twice.'
    );
  }
  appPolicy = policy;
}

/**
 * Run `initAppAuthorizationPolicy()` once, lazily, before the first read.
 *
 * The gate rather than a hand-rolled latch, for the reasons in `lib/fork-init.ts`
 * — and lazily rather than at boot because the policy is read inside a request,
 * and a registration made in the boot realm fills a map the request realm never
 * sees. `getAuthorizationPolicy()` is called at the top of every guarded
 * request, which is exactly the before-first-read shape the gate is for.
 */
const appInit = createAppInitGate<AuthorizationPolicy | null>({
  label: 'authorization: initAppAuthorizationPolicy',
  subject: 'the app authorization policy',
  init: initAppAuthorizationPolicy,
  snapshot: () => appPolicy,
  restore: (before) => {
    appPolicy = before;
  },
  onFailure: () => {
    registrationFailed = true;
    // A second line, because the gate's own says "rolled back and disabled" and
    // for every other seam that means a feature is missing. Here it means the
    // admin console is refusing everyone until this is fixed, and an operator
    // reading 403s deserves to find that sentence in the log.
    logger.error('authorization: the app policy failed to register — running in SAFE MODE', {
      effect:
        'canAdminister denies every caller (the admin surface is closed) and every declared read narrows to the reader’s own rows.',
      fix: 'Fix lib/app/authorization.ts and redeploy. Sunrise deliberately does NOT fall back to its own default policy: a fork policy usually NARROWS the default, so falling back would widen access under a log line saying the feature is off.',
    });
  },
});

/**
 * The policy in force. Runs the fork's registration on first use.
 *
 * Prefer the {@link canAdminister} / {@link canRead} / {@link subjectScope}
 * wrappers below — they add the fail-closed handling. This is exported for a
 * fork's own tests and for {@link checkAuthorizationParity} call sites that want
 * to check the live policy rather than a candidate one.
 */
export function getAuthorizationPolicy(): AuthorizationPolicy {
  appInit.ensure();
  if (registrationFailed) return SAFE_MODE_POLICY;
  return appPolicy ?? DEFAULT_AUTHORIZATION_POLICY;
}

/** Whether a fork has registered a policy. **Tests only** — see the note below. */
export function hasAppAuthorizationPolicy(): boolean {
  // Deliberately does NOT run the gate, so it cannot answer "is this install
  // configured?" — before the first guarded request it says `false` on a fork
  // that has a policy. Fine for a test asserting what Sunrise ships; actively
  // misleading as a health check.
  return appPolicy !== null;
}

/** Test-only: drop the registered policy and re-arm the one-shot. */
export function __resetAuthorizationPolicyForTests(): void {
  appPolicy = null;
  registrationFailed = false;
  appInit.reset();
}

/**
 * Log a policy method that threw. Every caller then answers from
 * {@link SAFE_MODE_POLICY} rather than inventing a per-face fallback.
 *
 * A throwing policy is a policy that could not be evaluated, and an unevaluated
 * restriction is not permission — the same rule the provider-eligibility seam
 * runs on. But "deny" is not one answer here, it is three, and hand-writing them
 * per face broke the invariant this module exists to hold: `canRead` returning
 * `false` while `subjectScope` returned `{ userId }` is exactly the divergence
 * {@link checkAuthorizationParity} is for — a list containing the viewer's own
 * rows whose detail view 403s. One broken shared helper inside a fork's policy
 * makes both faces throw, so that was the LIKELY case, not a corner.
 *
 * Deferring to the safe-mode policy makes the fallback parity-consistent by
 * construction, and it is the same answer the install gives when a registration
 * fails — one degraded behaviour to reason about instead of two.
 */
function denyAfterThrow(face: string, error: unknown, viewer: AuthorizationPrincipal): void {
  logger.error(`authorization: ${face} threw — falling back to safe mode for this call`, {
    face,
    userId: viewer.userId,
    credential: viewer.credential,
    error: error instanceof Error ? error.message : String(error),
    fix: 'A policy that cannot answer must not be read as a yes. Fix the policy in lib/app/authorization.ts.',
  });
}

/**
 * May `viewer` use an admin surface? The question `withAdminAuth` and the admin
 * layout ask.
 *
 * @param resource what is being administered, or `null` when the route did not
 *   supply a `resource` resolver.
 */
export async function canAdminister(
  viewer: AuthorizationPrincipal,
  resource: AuthorizationResource | null = null,
  scope: AuthorizationScope = {}
): Promise<boolean> {
  try {
    // `=== true`, not a truthiness test: the declared return type is
    // `Promise<boolean>`, and a policy that answers with anything else has not
    // said yes. TypeScript stops a fork writing one; this keeps the wrapper's
    // own signature honest for a fork that reaches it from untyped code.
    return (await getAuthorizationPolicy().canAdminister(viewer, resource, scope)) === true;
  } catch (error) {
    denyAfterThrow('canAdminister', error, viewer);
    return await SAFE_MODE_POLICY.canAdminister(viewer, resource, scope);
  }
}

/**
 * May `viewer` keep using an MCP key in `scope.org`? `null` when the policy in
 * force does not answer the question ({@link AuthorizationPolicy.canUseMcpKey}
 * is optional), so the caller asks core's admin mint route instead. A policy
 * that throws is answered from {@link SAFE_MODE_POLICY}, which refuses.
 *
 * Asked by the MCP transport's standing check
 * (`lib/orchestration/mcp/auth.ts`), inside the key's org.
 */
export async function canUseMcpKey(
  viewer: AuthorizationPrincipal,
  scope: AuthorizationScope
): Promise<boolean | null> {
  const policy = getAuthorizationPolicy();
  if (!policy.canUseMcpKey) return null;
  try {
    return (await policy.canUseMcpKey(viewer, scope)) === true;
  } catch (error) {
    denyAfterThrow('canUseMcpKey', error, viewer);
    return (await SAFE_MODE_POLICY.canUseMcpKey?.(viewer, scope)) === true;
  }
}

/**
 * May `viewer` read what `target` names? Build the target with
 * {@link readTargetFor} or {@link readSubject}.
 */
export async function canRead(
  viewer: AuthorizationPrincipal,
  target: ReadTarget,
  scope: AuthorizationScope = {}
): Promise<boolean> {
  try {
    return (await getAuthorizationPolicy().canRead(viewer, target, scope)) === true;
  } catch (error) {
    denyAfterThrow('canRead', error, viewer);
    return await SAFE_MODE_POLICY.canRead(viewer, target, scope);
  }
}

/**
 * Which subjects may `viewer` see? `AND` this into a list query so the list and
 * the single-row read cannot disagree.
 *
 * On a throwing policy this answers from {@link SAFE_MODE_POLICY} — the viewer's
 * own rows — rather than returning `{}`, which is the *widest* value this type
 * can express.
 */
export async function subjectScope(
  viewer: AuthorizationPrincipal,
  scope: AuthorizationScope = {}
): Promise<SubjectFilter> {
  try {
    const filter = await getAuthorizationPolicy().subjectScope(viewer, scope);

    // Shape-checked, not trusted. This face is the only one whose wrong answer
    // is WIDER than its right one, because "no `userId` key" means EVERY
    // subject — the same absence-means-unrestricted shape the `ReadTarget`
    // union exists to remove, left standing in the sibling face.
    //
    // `SubjectFilter` cannot take the union treatment: it is spread straight
    // into a Prisma `where`, and making a fork unpack it at every list endpoint
    // would reintroduce the per-call-site duplication that let the two guards
    // drift apart. So the invariant is enforced here instead, at the one place
    // every caller passes through.
    if (typeof filter !== 'object' || filter === null) {
      logger.error(
        'authorization: subjectScope returned a non-object — falling back to safe mode',
        { userId: viewer.userId, returned: typeof filter }
      );
      return await SAFE_MODE_POLICY.subjectScope(viewer, scope);
    }

    // Present-but-not-a-string is the case that matters, and it is reachable in
    // TypeScript: `exactOptionalPropertyTypes` is off in this repo, so
    // `{ userId: await lookupOrgOwner(v) }` type-checks when the lookup returns
    // `undefined`. That is a fork MEANING to narrow and failing to — the exact
    // opposite of `{}`, which is a fork deliberately not narrowing — and the two
    // are indistinguishable to `subjectFilterSelects`. An empty string is caught
    // for the same reason: `{ userId: row.ownerId ?? '' }` narrows to a subject
    // nobody is, which is safe, but it is not what the author meant either.
    if ('userId' in filter && (typeof filter.userId !== 'string' || filter.userId === '')) {
      logger.error(
        'authorization: subjectScope named a userId that is not a usable id — falling back to safe mode',
        {
          userId: viewer.userId,
          returned: typeof filter.userId,
          fix: 'Return `{}` to mean "every subject" — deliberately, and visibly. A `userId` key holding undefined or an empty string is a narrowing that failed, and treating it as an absent key would widen the query to the whole table.',
        }
      );
      return await SAFE_MODE_POLICY.subjectScope(viewer, scope);
    }

    return filter;
  } catch (error) {
    denyAfterThrow('subjectScope', error, viewer);
    return await SAFE_MODE_POLICY.subjectScope(viewer, scope);
  }
}

/** Does a `where` fragment from {@link subjectScope} select `subject`? */
export function subjectFilterSelects(filter: SubjectFilter, subject: string): boolean {
  // No `userId` key is "every subject" — which is why the check is for the key
  // being absent, not for it being falsy.
  return filter.userId === undefined || filter.userId === subject;
}

/** One principal, and the subjects to check the two read faces against. */
export interface AuthorizationParityCase {
  /** Names the case in a violation. Defaults to the principal's user id. */
  label?: string;
  viewer: AuthorizationPrincipal;
  /** Concrete subject ids. Include at least the viewer and one other. */
  subjects: readonly string[];
  scope?: AuthorizationScope;
  /**
   * A resource to attach to each subject, if your `canRead` branches on one.
   *
   * Without it the faces are compared on `readSubject(id)` — no resource —
   * which is not the shape a route with a resolver produces. `subjectScope` has
   * no resource to be told about, so a `canRead` that branches on the resource
   * for a CONCRETE subject cannot be in parity with it at all; this exists so
   * you can check the shape your routes actually produce rather than an
   * adjacent one.
   */
  resource?: AuthorizationResource;
}

/** One disagreement between `canRead` and `subjectScope`. */
export interface AuthorizationParityViolation {
  /** The case's `label`, or the viewer's user id. */
  case: string;
  /** The subject the two faces disagreed about, or `'(none)'` for a setup fault. */
  subject: string;
  /** What `canRead` said, when it was asked. */
  canRead?: boolean;
  /** Whether `subjectScope`'s fragment selects the subject, when it was asked. */
  inSubjectScope?: boolean;
  /** What is wrong, in a sentence an assertion message can print verbatim. */
  message: string;
}

/**
 * Check that a policy's two read faces agree, and report every disagreement.
 *
 * A pure function returning violations rather than an assertion helper, and no
 * vitest import — a fork's own harness (or a runtime health check) can call it,
 * and Sunrise's thin assertion lives in `tests/`.
 *
 * **It reports setup faults as violations too**, which is not padding: a parity
 * check run over zero cases, or over a case with no subjects, passes while
 * proving nothing. That is the failure mode this whole file is written against,
 * and a checker is not exempt from it.
 *
 * **It checks the POLICY, not the call sites**, and that boundary has already
 * cost something. If a handler asks `subjectScope` with a principal it built
 * itself rather than the one its guard used (`session.principal`, see
 * `AuthenticatedSession`), the two faces can disagree on a live request while a
 * policy passes clean here — the disagreement is in the caller, and nothing in
 * this function can see it.
 *
 * ```ts
 * const violations = await checkAuthorizationParity(myPolicy, [
 *   { label: 'a member', viewer: { userId: 'u1', credential: 'session' }, subjects: ['u1', 'u2'] },
 * ]);
 * expect(violations).toEqual([]);
 * ```
 */
export async function checkAuthorizationParity(
  policy: AuthorizationPolicy,
  cases: readonly AuthorizationParityCase[]
): Promise<AuthorizationParityViolation[]> {
  const violations: AuthorizationParityViolation[] = [];

  if (cases.length === 0) {
    return [
      {
        case: '(no cases)',
        subject: '(none)',
        message:
          'checkAuthorizationParity was called with no cases, so it could not have found a violation. Pass at least one principal with at least two subjects.',
      },
    ];
  }

  for (const testCase of cases) {
    const name = testCase.label ?? testCase.viewer.userId;
    const scope = testCase.scope ?? {};

    if (testCase.subjects.length === 0) {
      violations.push({
        case: name,
        subject: '(none)',
        message: `Case "${name}" names no subjects, so nothing was compared for it.`,
      });
      continue;
    }

    // A case that names only the viewer proves nothing, and it is the shape a
    // fork reaches for first. Every self-inclusive policy agrees with itself
    // about the viewer — correct ones and divergent ones alike — so this
    // passed clean on the counter-example policy in `lib/app/authorization.ts`
    // that is labelled, in that file, as deliberately wrong. The `subjects`
    // field has said "include at least the viewer and one other" since it was
    // written; nothing enforced it, which made this checker an instance of the
    // failure it exists to catch.
    if (!testCase.subjects.some((subject) => subject !== testCase.viewer.userId)) {
      violations.push({
        case: name,
        subject: '(none)',
        message: `Case "${name}" names only the viewer as a subject, so the two faces agree trivially and a divergent policy would pass. Add at least one subject the viewer is not.`,
      });
      continue;
    }

    const filter = await policy.subjectScope(testCase.viewer, scope);

    for (const subject of testCase.subjects) {
      // Only the `'subject'` arm is in the relation: `'nothing'` and
      // `'unattributed'` are not subjects, so `subjectScope` has nothing to say
      // about them and they are answered in the policy rather than checked here.
      const readable = await policy.canRead(
        testCase.viewer,
        readSubject(subject, testCase.resource ?? null),
        scope
      );
      const selected = subjectFilterSelects(filter, subject);
      if (readable === selected) continue;

      violations.push({
        case: name,
        subject,
        canRead: readable,
        inSubjectScope: selected,
        message: readable
          ? `Case "${name}": canRead permits subject "${subject}" but subjectScope hides it — a single-row read succeeds where the list it belongs to comes back empty.`
          : `Case "${name}": subjectScope selects subject "${subject}" but canRead denies it — the list leaks a row the detail view refuses.`,
      });
    }
  }

  return violations;
}
