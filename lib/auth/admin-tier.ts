/**
 * Which admin surfaces are the org's — the one roster (§111 t-810).
 *
 * Every admin surface is the **platform's** unless it says otherwise: an
 * undeclared API route, page or nav item admits a platform admin and nobody
 * else, which is what every one of them did before this module existed. A
 * surface that is the customer's says so, and only then may an org
 * OWNER/ADMIN of the entered org use it. Fail-closed by construction, so an
 * upgrade opens nothing a fork did not opt into, and opening a surface is a
 * one-line, reviewed diff.
 *
 * The declarations live in three places, and this module is what makes them
 * one roster:
 *
 * - **API routes** declare at the call site: `withAdminAuth(handler, { tier:
 *   'org' })`. The guard passes it to the policy as `scope.tier`; the policy
 *   decides. {@link ORG_TIER_ADMIN_ROUTES} lists core's, a fork lists its own
 *   in `lib/app/admin-tier-routes.ts`, and
 *   `tests/unit/scripts/ci/admin-tier-roster.test.ts` fails naming any route
 *   marked org-tier that neither lists (or listed and not marked).
 * - **Pages** declare here, in {@link ORG_TIER_ADMIN_PAGES}, because a page
 *   cannot: Next.js refuses unknown exports from a `page.tsx`, and a check a
 *   page has to remember to call is fail-OPEN for every page that forgets. A
 *   fork lists its own in `lib/app/admin-tier.ts` with
 *   {@link registerOrgTierAdminPage}. The admin layout reads both lists on
 *   every full load (`orgTierAdminPages()` in
 *   `lib/auth/org-tier-admin-pages.ts`) and hands them to the client gate,
 *   which judges every in-app navigation against them
 *   (`components/admin/admin-tier-gate.tsx`), both through {@link adminPageTier}.
 * - **Nav items** carry `tier` (`lib/admin-nav/registry.ts`), and the sidebar
 *   shows an org admin only those whose page is on the list the layout read.
 *   A core item marked `'org'` must point at a page listed here; the roster
 *   test holds that.
 *
 * A few core pages are open to every viewer the console admits, whatever
 * their tier ({@link EVERY_VIEWER_ADMIN_PAGES}, t-1091): the access explainer,
 * whose route answers each viewer for themselves. A fork adds its own with
 * {@link registerEveryViewerAdminPage} (#1456), and the layout hands
 * the combined list to the client gate and the sidebar as it hands the others.
 *
 * A fork can also take core's orchestration off all three for its install
 * ({@link closeCoreOrgTierSection}, t-929): the pages leave the list the
 * layout and the sidebar read, and the guard treats the section's routes as
 * undeclared ({@link effectiveRouteTier}).
 *
 * **Named tiers (t-999).** A fork can open some of its own surfaces to people
 * narrower than an org admin, such as an agency's staff working in a client's
 * org: it registers a tier with {@link registerAdminTier}, saying who holds
 * it, and declares that tier where it would declare `'org'` — on the page
 * (`registerOrgTierAdminPage(pattern, { tier })`), the route
 * (`withAdminAuth(handler, { tier })`) and the nav item. The org's
 * OWNER/ADMIN open a named-tier surface as they open an `'org'` one (the
 * owner's ruling on t-999), so moving a page from `'org'` to a named tier
 * only adds people. A holder opens the surfaces of the tiers they hold and
 * nothing else: no `'org'` surface, no platform one.
 *
 * **Switches (§135 t-1034).** A surface of the org's or a named tier may also
 * say which entitlement switch it needs (`lib/tenancy/entitlements.ts`): the
 * page with `registerOrgTierAdminPage(pattern, { tier, requires })`, the route
 * with `withAdminAuth(handler, { tier, requires })` and the nav item with
 * `requires`. The guard and the layout hand it to the policy as
 * `scope.requires`, and the default policy refuses whoever the tier admitted
 * when their org lacks the switch, so the menu, the page and the route agree.
 * A platform admin is not limited by switches. One switch per surface, and
 * none on a platform-tier one, where it would mean nothing.
 *
 * **Where the refusal actually happens.** The API is the authority: a page is
 * a shell over `serverFetch` calls, and every one of those reaches a guard that
 * asks the policy with the route's own tier. The page-level refusal is the
 * layout's, and a layout runs on a full load only — Next.js does not re-render
 * it on in-app navigation (see the framework's authentication guide, "Layouts
 * and auth checks"). The client gate covers that navigation for the reader; it
 * is not a security boundary and does not claim to be. A database check in
 * `proxy.ts` would cover it server-side, and the framework says not to put one
 * there: the proxy runs on every route, prefetches included.
 *
 * **Imports nothing at runtime** (one type, which compiles away). Read by `proxy.ts` (on every request), a server layout,
 * client components and the fork's scaffold, so it stays a leaf: the scaffold
 * imports the registrar from here, and this must not import the scaffold back.
 * Running the fork's init lives in `lib/auth/org-tier-admin-pages.ts`, which
 * the server layout alone reads — one realm, so the list a client gate judges
 * by is the list the server built, not one the browser rebuilt.
 *
 * @see lib/auth/authorization.ts — `AuthorizationScope.tier`, and the default policy's tier arm
 * @see .context/auth/authorization.md — "Admin tiers"
 * @see lib/app/admin-tier.ts — the fork's pages
 * @see lib/auth/org-tier-admin-pages.ts — the fork's init, and the combined list
 */

import type { AuthorizationPrincipal } from '@/lib/auth/authorization';
import { APP_MESSAGE_NAMESPACES } from '@/lib/i18n/registry';

/**
 * The tier core's admin surfaces declare. Only one value: the absence of a
 * tier is the platform tier, so there is no `'platform'` to pass and no way
 * to declare one that widens anything. A fork's narrower tiers are named
 * ({@link NamedAdminTier}), and {@link DeclaredAdminTier} is either.
 */
export type AdminTier = 'org';

/**
 * A tier a fork registered with {@link registerAdminTier} (t-999): a name such
 * as `'page_designs'`, held by whoever the fork's `holds()` says, and by the
 * org's OWNER/ADMIN. Never `'org'` or `'platform'`.
 */
export type NamedAdminTier = string;

/**
 * Any tier a surface may declare: `'org'`, or a named tier the fork
 * registered. Written `string & {}` so editors still offer `'org'`.
 */
export type DeclaredAdminTier = AdminTier | (NamedAdminTier & {});

/**
 * Who the admin console is for, as the layout worked it out for one viewer:
 * a platform admin sees every surface, an org admin the org-tier ones only.
 * The question the mixed pages ask, to decide whether to render their
 * platform-ops half; {@link AdminReach} is what one viewer may open.
 */
export type AdminViewerTier = 'platform' | 'org';

/**
 * What one viewer may open in the admin console, as the layout asked the
 * policy on a full load: every surface, or the surfaces of the tiers it
 * admitted them to. `landing` is where `/admin` sends a viewer who holds
 * named tiers and not `'org'` — the first of their tiers that names one — or
 * `null`. Plain data, so the layout hands it to the browser-side gate and the
 * sidebar as a prop.
 */
export type AdminReach =
  | 'platform'
  | {
      readonly tiers: readonly DeclaredAdminTier[];
      readonly landing: string | null;
      /**
       * The switch requirements the policy admitted this viewer to, each with
       * the tier it was asked for (§135 t-1034). A surface declaring
       * `requires` opens only when its tier and switch are here. Absent or
       * empty, every surface that requires a switch is refused, which is the
       * safe reading of a reach built before switches existed.
       *
       * Only switches some registered page requires are asked about, so a
       * switch no page requires is never here, and {@link reachesTier} says
       * no to it for every org. A nav item's `requires` is its page's (the
       * roster test holds them equal); anything else that asks about a
       * switch should ask one a page requires, or read the org's switches.
       */
      readonly switchesMet?: readonly AdminSwitchGrant[];
    };

/**
 * One switch requirement the policy admitted a viewer to: a surface of this
 * tier requiring this switch. Plain data, like {@link AdminReach}.
 */
export interface AdminSwitchGrant {
  readonly tier: DeclaredAdminTier;
  readonly requires: string;
}

/** A page the fork registered with `requires`: its pattern, and the switch. */
export interface AdminPageRequirement {
  readonly pattern: string;
  readonly requires: string;
}

/** A page a fork registered for a named tier: its pattern, and the tier. */
export interface NamedTierAdminPage {
  readonly pattern: string;
  readonly tier: NamedAdminTier;
}

/** Who holds a named tier, as {@link NamedAdminTierDefinition.holds} answers it. */
export type NamedAdminTierHolds = (
  viewer: Readonly<AuthorizationPrincipal & { orgId: string }>
) => boolean | Promise<boolean>;

/**
 * A named tier, as the fork registers it with {@link registerAdminTier}.
 */
export interface NamedAdminTierDefinition {
  /**
   * Does this principal hold the tier in the org they entered? Asked by the
   * default policy only for a browser session, at `multi`, acting in an org
   * (`viewer.orgId`, `viewer.orgRole`), on a surface declared for this tier,
   * and only when they are not already that org's OWNER/ADMIN or a platform
   * admin. Answer for `viewer.orgId` and no other org. May be async (a lookup
   * of the fork's own rows). A throw, or anything but `true`, is no.
   *
   * **Optional** (t-1123). With none, the tier is held by a MEMBER whose
   * membership's grant lists it: the platform's record of named tiers, which
   * an org admin sets on the Members page or with the org invitation
   * (`lib/tenancy/tier-grants.ts`). Give one only when who holds the tier is
   * decided by your own rows; to read the grant as part of your answer, call
   * `membershipGrantHolds(viewer, tier)` from `lib/tenancy/tier-grants.ts`
   * and set {@link grantable}.
   *
   * Load the lookup with `await import(…)` inside the function rather than
   * a static import at the top of `lib/app/admin-tier.ts`. The authorization
   * policy imports that scaffold to read this registry, so a module it
   * imports statically that in turn imports the guards or the policy is an
   * import cycle, and one that reads them at module scope fails at boot.
   */
  holds?: NamedAdminTierHolds;
  /**
   * May an org admin grant this tier to a MEMBER, on the Members page, with an
   * invitation, or through the API (t-1123)? Defaults to `true` for a tier with
   * no {@link holds} (the grant is what holds it) and `false` for one with its
   * own, whose answer the grant would not change unless that `holds()` reads
   * it. Set `true` beside your own `holds()` only when it calls
   * `membershipGrantHolds()`. `false` with no `holds()` is refused: nobody but
   * the org's admins could ever hold such a tier.
   */
  grantable?: boolean;
  /**
   * Where `/admin` sends someone who holds this tier and is not an org admin:
   * a page registered for this tier, or one open to every admin viewer
   * (`registerEveryViewerAdminPage()`, #1456), written word for word with
   * literal segments (`/admin/designs`). Optional; with none, it is the first
   * page registered for the tier that has no `[x]` segment. One that is
   * neither is ignored and logged (that default is used instead), and the roster
   * test fails on it.
   */
  landing?: string;
  /**
   * What the tier is called where the console explains access (§143): a few
   * plain words, such as "Agency designers". Optional; with none, the access
   * explainer shows the tier's name with its first letter capitalised and `_`
   * and `-` as spaces. Plain text, or `{ message }` naming a key in your
   * catalogue (`lib/app/messages.ts`) so it is translated. Nothing is
   * decided by it.
   */
  label?: AdminText;
  /**
   * One or two sentences on who holds the tier and what it is for, shown
   * beside {@link label} on the access explainer (§143). Optional.
   */
  description?: AdminText;
}

/**
 * Words an app gives the console for a reader, not a decision: plain text, or
 * `{ message }` naming a key in the app's catalogue (`lib/app/messages.ts`,
 * such as `'app.access.designers'`), which is then shown in the viewer's
 * language. Used by named tiers' labels and by the access explainer's seam
 * (`lib/app/access-explainer.ts`, §143).
 */
export type AdminText = string | { readonly message: string };

/** The longest plain {@link AdminText} a label may be. */
export const MAX_ADMIN_TEXT_LABEL = 80;
/** The longest plain {@link AdminText} a description may be. */
export const MAX_ADMIN_TEXT_DESCRIPTION = 600;
/** What a catalogue key in {@link AdminText} may look like: dotted segments. */
const ADMIN_TEXT_MESSAGE_KEY = /^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)+$/;

/** Is `key` a dotted key in a downstream tier's own namespace (`app.…`, `framework.…`)? */
function isAppMessageKey(key: string): boolean {
  return ADMIN_TEXT_MESSAGE_KEY.test(key) && APP_MESSAGE_NAMESPACES.includes(key.split('.')[0]);
}

/**
 * Check one {@link AdminText} an app passed, and return it trimmed and frozen.
 * Throws a `TypeError` naming `what` on a value that is neither a non-empty
 * string of at most `max` characters nor `{ message }` with a dotted key in
 * the app's own namespace (`app.…` or `framework.…`), so a mistake registers
 * nothing. A platform key is reworded with `overridePlatformMessages()`, not
 * named here.
 */
export function adminTextOrThrow(value: unknown, what: string, max: number): AdminText {
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.length === 0) throw new TypeError(`${what} is empty`);
    if (text.length > max) throw new TypeError(`${what} is longer than ${max} characters`);
    return text;
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { message?: unknown }).message === 'string' &&
    isAppMessageKey((value as { message: string }).message)
  ) {
    return Object.freeze({ message: (value as { message: string }).message });
  }
  throw new TypeError(
    `${what} is neither plain text nor { message } naming a key in the app's catalogue such as 'app.access.title'`
  );
}

/** Are two {@link AdminText} values the same words? */
function sameAdminText(a: AdminText | undefined, b: AdminText | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (typeof a === 'string' || typeof b === 'string') return a === b;
  return a.message === b.message;
}

/**
 * Admin pages an org OWNER/ADMIN may open, as route patterns: the path under
 * `app/` with dynamic segments written as the directory names them
 * (`/admin/orchestration/agents/[id]`). Each entry is one page. A pattern does
 * NOT cover the pages below it, so a sub-page added later is the platform's
 * until it is listed — the same fail-closed default as everything else here.
 *
 * The customer's sections (§111 t-811): the pages the control-plane map in
 * `.context/architecture/multi-tenancy.md` puts on the customer's side. And
 * the mixed pages (§111 t-812) — the orchestration dashboard, costs,
 * executions and the MCP landing — which an org admin opens to their org's
 * half: each page asks who is viewing (`lib/auth/admin-page-viewer.ts`) and
 * renders its platform-ops panels for a platform viewer only, and the routes
 * behind those panels stay undeclared. Analytics is listed with them but has
 * no platform-ops half: every figure on it is the org's, so it does not ask.
 * `/admin` itself is here so it can send an org admin to the dashboard; the
 * overview it sends a platform admin to is not. Members (§111 t-813) is the org's
 * roster, over `/api/v1/orgs/[id]/members`, which the org arm already admits
 * an org admin to; Users stays the platform's. Support access (§121 t-823) is
 * the org's consent to vendor support, over `/api/v1/orgs/[id]/support-grants`,
 * the same org arm. Domains (§140 t-1137) is the org's own subdomains, over
 * `/api/v1/orgs/[id]/subdomains`; the staff review queue,
 * `/admin/subdomains`, stays the platform's. The roster test
 * pins this list, so widening it fails until the test is updated in the same
 * diff. Frozen, because it is a constant and not a registry: nothing adds to
 * it at runtime. A fork's pages go in a registry of their own beside it
 * ({@link registerOrgTierAdminPage}), which this list never sees.
 */
export const ORG_TIER_ADMIN_PAGES: readonly string[] = Object.freeze([
  '/admin',
  '/admin/orchestration',
  '/admin/orchestration/costs',
  '/admin/orchestration/analytics',
  '/admin/orchestration/executions',
  '/admin/orchestration/mcp',
  '/admin/orchestration/agents',
  '/admin/orchestration/agents/new',
  '/admin/orchestration/agents/[id]',
  '/admin/orchestration/agents/compare',
  '/admin/orchestration/workflows',
  '/admin/orchestration/workflows/new',
  '/admin/orchestration/workflows/[id]',
  '/admin/orchestration/triggers',
  '/admin/orchestration/triggers/new',
  '/admin/orchestration/triggers/[id]',
  '/admin/orchestration/knowledge',
  '/admin/orchestration/knowledge/[id]/cleanup',
  '/admin/orchestration/conversations',
  '/admin/orchestration/conversations/[id]',
  '/admin/orchestration/evaluations',
  '/admin/orchestration/evaluations/new',
  '/admin/orchestration/evaluations/[id]',
  '/admin/orchestration/evaluations/datasets',
  '/admin/orchestration/evaluations/datasets/new',
  '/admin/orchestration/evaluations/datasets/[id]',
  '/admin/orchestration/evaluations/runs',
  '/admin/orchestration/evaluations/runs/new',
  '/admin/orchestration/evaluations/runs/[id]',
  '/admin/orchestration/experiments',
  '/admin/orchestration/experiments/[id]/compare',
  '/admin/orchestration/event-subscriptions',
  '/admin/orchestration/event-subscriptions/new',
  '/admin/orchestration/event-subscriptions/[id]',
  '/admin/orchestration/event-subscriptions/dlq',
  '/admin/orchestration/mcp/keys',
  '/admin/orchestration/approvals',
  '/admin/orchestration/executions/[id]',
  // A legacy URL that redirects to the executions page. Listed because the
  // `[id]` pattern above names its URL too, and the roster check wants every
  // page a pattern names on the list by name.
  '/admin/orchestration/executions/live',
  '/admin/members',
  '/admin/org-options',
  '/admin/provider-keys',
  '/admin/support-access',
  '/admin/domains',
  '/admin/waitlist',
  '/admin/billing',
]);

/** Where the access explainer lives (§143 t-1091): the sidebar and every link name it from here. */
export const ACCESS_EXPLAINER_PAGE = '/admin/access';

/**
 * Admin pages every viewer the console admits may open (§143 t-1091): a
 * platform admin, an org OWNER/ADMIN, and a holder of any of the app's named
 * tiers. Someone the console admits to nothing, an org MEMBER included, is
 * still turned away. Each viewer sees their own slice of such a page, because
 * the page is a shell over a route that narrows its answer to the caller.
 *
 * A class of its own because no tier fits: an `'org'` page is closed to a
 * named-tier holder, and a named-tier page belongs to one tier. Exact
 * patterns, matched as {@link ORG_TIER_ADMIN_PAGES} is, so a page added below
 * one is not in the class until it is listed.
 *
 * **Core's list.** Frozen, and its section is in {@link CORE_ADMIN_SECTIONS},
 * so a fork cannot list a page here or under it. The roster test pins it.
 * Widening it opens a page to every tier holder of every fork, so it holds
 * pages whose route answers each viewer for themselves, and nothing else. A
 * fork lists its own pages of this class with
 * {@link registerEveryViewerAdminPage}, under the same rule.
 */
export const EVERY_VIEWER_ADMIN_PAGES: readonly string[] = Object.freeze([ACCESS_EXPLAINER_PAGE]);

/**
 * Is the page at this pathname one open to every admin viewer? Judged against
 * `pages`: by default {@link EVERY_VIEWER_ADMIN_PAGES} and whatever the fork
 * registered with {@link registerEveryViewerAdminPage} in this realm. The
 * browser runs no fork init, so a client component passes the list the
 * layout read (`everyViewerAdminPages()` in `lib/auth/org-tier-admin-pages.ts`).
 */
export function isEveryViewerAdminPage(
  pathname: string | null | undefined,
  pages: readonly string[] = everyViewerAdminPagesHere()
): boolean {
  if (!pathname) return false;
  return pages.some((pattern) => matchesAdminPagePattern(pattern, pathname));
}

/**
 * The top-level admin sections core owns: the first segment under `/admin` of
 * every core admin page. A fork's page may not sit inside one
 * ({@link registerOrgTierAdminPage}), which is what keeps the fork's list from
 * reaching a core page — a platform one, `/admin/users`, or one a core upgrade
 * adds later under a section the fork had widened. The roster test holds this
 * to the tree: every core page listed here and every core nav item is under
 * one of these, and each is a directory under `app/admin`.
 */
export const CORE_ADMIN_SECTIONS: readonly string[] = Object.freeze([
  'access',
  'billing',
  'domains',
  'features',
  'logs',
  'members',
  'orchestration',
  'org-options',
  'orgs',
  'overview',
  'provider-keys',
  'subdomains',
  'support-access',
  'users',
  'waitlist',
]);

/** One literal segment of a page's path: what a directory under `app/` that is a URL segment may be called. */
const STATIC_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._~-]*$/;
/** One dynamic segment, `[id]` — not a catch-all `[...x]` or an optional one `[[...x]]`. */
const DYNAMIC_SEGMENT = /^\[[A-Za-z0-9_-]+\]$/;

/** The fork's org-tier page patterns, in registration order — named-tier pages included. */
const appPages = new Set<string>();
/** {@link appPages} as a frozen array, rebuilt only after it changes. */
let appPagesView: readonly string[] | null = null;
/** The fork's pages registered for a named tier (t-999), by pattern. */
const appPageTiers = new Map<string, NamedAdminTier>();
/** {@link appPageTiers} as a frozen array, rebuilt only after it changes. */
let appPageTiersView: readonly NamedTierAdminPage[] | null = null;
/** The switch each of the fork's pages requires (t-1034), by pattern. */
const appPageRequires = new Map<string, string>();
/** {@link appPageRequires} as a frozen array, rebuilt only after it changes. */
let appPageRequiresView: readonly AdminPageRequirement[] | null = null;
/** The fork's named tiers (t-999), in registration order. */
const namedTiers = new Map<NamedAdminTier, RegisteredNamedAdminTier>();
/** {@link namedTiers} as a frozen array, rebuilt only after it changes. */
let namedTiersView: readonly (readonly [NamedAdminTier, RegisteredNamedAdminTier])[] | null = null;
/** The fork's pages open to every admin viewer (#1456), in registration order. */
const appEveryViewerPages = new Set<string>();
/** {@link appEveryViewerPages} as a frozen array, rebuilt only after it changes. */
let appEveryViewerPagesView: readonly string[] | null = null;
/** Core's every-viewer pages, then {@link appEveryViewerPages}: frozen, rebuilt only after it changes. */
let everyViewerPagesView: readonly string[] | null = null;

/** What a named tier may be called: lower case, a letter first, at most 48 characters. */
const NAMED_TIER = /^[a-z][a-z0-9_-]{0,47}$/;

/**
 * Names a named tier may not take: `'org'` is core's tier, and `'platform'`
 * is what the absence of a tier means. A named tier spelled as either would
 * read as one of them in review, and `'org'` would be answered as `'org'`.
 */
const RESERVED_TIER_NAMES: readonly string[] = Object.freeze(['org', 'platform']);

/**
 * A named tier as the registry holds it: whether it may be granted, resolved.
 * `holds` is the app's own, or absent when the grant answers: the policy
 * (`lib/auth/authorization.ts`) reads the grant then. Not resolved here,
 * because client components import this module and the grant's reader
 * reaches the database.
 */
export type RegisteredNamedAdminTier = Readonly<
  Omit<NamedAdminTierDefinition, 'grantable'> & { grantable: boolean }
>;

/**
 * Register a tier narrower than an org admin (t-999), and say who holds it.
 * Call it from `initAppOrgTierAdminPages()` in `lib/app/admin-tier.ts`, before
 * the pages that declare it, so a throw part-way rolls the tier back with its
 * pages.
 *
 * A surface declared for the tier opens to the org's OWNER/ADMIN, as an
 * `'org'` surface does, and to whoever `holds()` says holds it in the org they
 * entered — at `multi`, for a browser session, as for the org tier. A holder
 * opens that tier's surfaces only: no `'org'` surface, no platform one, and no
 * other named tier's unless they hold that too.
 *
 * Throws, so a mistake opens nothing, on a name that is not lower case
 * letters, digits, `_` and `-` (a letter first, at most 48), on `'org'` or
 * `'platform'`, on a `holds` that is not a function, on a `landing` that is
 * not a plain `/admin/…` path, and on a `label` or `description` that is not
 * {@link AdminText} (§143).
 *
 * Registering a name again replaces its definition, as `registerNavSection()`
 * replaces a section: under `next dev` a hot reload of the scaffold runs the
 * init again with a fresh `holds` closure while this registry, which the
 * scaffold imports rather than the reverse, keeps the old one. Refusing the
 * second call would fail that init and leave the stale `holds()` answering.
 *
 * @example
 * ```ts
 * registerAdminTier('page_designs', {
 *   holds: async (viewer) => {
 *     const { agencyHoldsArea } = await import('@/lib/app/agency-access');
 *     return agencyHoldsArea(viewer.orgId, viewer.userId, 'page_designs');
 *   },
 *   landing: '/admin/designs',
 * });
 * registerOrgTierAdminPage('/admin/designs', { tier: 'page_designs' });
 * ```
 */
export function registerAdminTier(
  name: NamedAdminTier,
  definition: NamedAdminTierDefinition
): void {
  const refuse = (why: string): never => {
    throw new TypeError(`registerAdminTier: ${JSON.stringify(name)} ${why}`);
  };
  if (typeof name !== 'string' || !NAMED_TIER.test(name)) {
    refuse(
      'is not a tier name — lower case letters, digits, _ and -, starting with a letter, at most 48 characters.'
    );
  }
  if (RESERVED_TIER_NAMES.includes(name)) {
    refuse(
      "is reserved: 'org' is core's tier and 'platform' is what no tier means. Name the narrower audience."
    );
  }
  if (typeof definition !== 'object' || definition === null) {
    refuse('has no definition.');
  }
  const ownHolds = definition.holds;
  if (ownHolds !== undefined && typeof ownHolds !== 'function') {
    refuse('has a holds that is not a function.');
  }
  if (definition.grantable !== undefined && typeof definition.grantable !== 'boolean') {
    refuse('has a grantable that is not true or false.');
  }
  const grantable = definition.grantable ?? ownHolds === undefined;
  if (ownHolds === undefined && !grantable) {
    refuse(
      'is not grantable and has no holds(), so nobody but the org’s admins could hold it. Give a holds(), or let it be granted.'
    );
  }
  const { landing } = definition;
  if (landing !== undefined && !isPlainAdminPath(landing)) {
    refuse(
      `has a landing (${JSON.stringify(landing)}) that is not a plain /admin/ path: literal segments only, with no trailing slash, query, fragment or [x].`
    );
  }
  const label =
    definition.label === undefined
      ? undefined
      : adminTextOrThrow(
          definition.label,
          `registerAdminTier: ${JSON.stringify(name)}'s label`,
          MAX_ADMIN_TEXT_LABEL
        );
  const description =
    definition.description === undefined
      ? undefined
      : adminTextOrThrow(
          definition.description,
          `registerAdminTier: ${JSON.stringify(name)}'s description`,
          MAX_ADMIN_TEXT_DESCRIPTION
        );
  const existing = namedTiers.get(name);
  if (
    existing !== undefined &&
    existing.holds === ownHolds &&
    existing.grantable === grantable &&
    existing.landing === landing &&
    sameAdminText(existing.label, label) &&
    sameAdminText(existing.description, description)
  ) {
    return;
  }
  namedTiers.set(
    name,
    Object.freeze({
      ...(ownHolds === undefined ? {} : { holds: ownHolds }),
      grantable,
      landing,
      ...(label === undefined ? {} : { label }),
      ...(description === undefined ? {} : { description }),
    })
  );
  namedTiersView = null;
}

/**
 * `/admin/` then one or more literal segments: a page you can type, not a
 * pattern, with no trailing slash, query or fragment. What a landing must be,
 * here and in `lib/auth/admin-landing.ts`.
 */
export function isPlainAdminPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.startsWith('/admin/') &&
    path
      .split('/')
      .slice(2)
      .every((segment) => STATIC_SEGMENT.test(segment))
  );
}

/** Options for {@link registerOrgTierAdminPage}. */
export interface OrgTierAdminPageOptions {
  /**
   * The tier the page is for: `'org'` (the default) or a named tier
   * registered with {@link registerAdminTier} before this call (t-999).
   */
  tier?: DeclaredAdminTier;
  /**
   * The entitlement switch the page needs (§135 t-1034), by its key: an org
   * admin or tier holder whose org lacks it is refused the page, and the
   * sidebar hides an item over it. A platform admin is not limited by it.
   * Name a switch the app registers (`registerEntitlementSwitch()`); one it
   * does not register is a switch no org has, and the roster test fails on
   * it. Mark the page's API routes and nav item with the same `requires`:
   * the page's refusal is the reader's, and the routes are the boundary.
   */
  requires?: string;
}

/**
 * What a switch key may look like: `ENTITLEMENT_KEY_PATTERN` in
 * `lib/validations/tenancy.ts`, repeated here because this module imports
 * nothing at runtime. `tests/unit/lib/auth/admin-tier.test.ts` holds the two
 * equal.
 */
export const ADMIN_REQUIRES_KEY_PATTERN = /^[a-z][a-z0-9_]{0,47}$/;

/**
 * List one of the fork's admin pages as org-tier. Call it from
 * `initAppOrgTierAdminPages()` in `lib/app/admin-tier.ts`: that is what runs
 * under the init gate, so a throw part-way rolls back every page the init
 * listed. A call at the scaffold's module scope still registers, but outside
 * the rollback.
 *
 * Takes one pattern, written as {@link ORG_TIER_ADMIN_PAGES} writes its own:
 * `/admin/` then literal segments and `[x]` dynamic ones, nothing else. Throws,
 * so a mistake opens nothing, on:
 *
 * - anything else — a trailing slash, an empty segment, a query string, a
 *   route group, a catch-all. The matcher reads none of them, so each would
 *   be a page the fork believes it opened that stays closed, or the reverse;
 * - a dynamic first segment (`/admin/[slug]`), which names every top-level
 *   admin page there is;
 * - a first segment that is one of {@link CORE_ADMIN_SECTIONS}. Those pages
 *   are core's, and core's org-tier ones are already listed; a fork that
 *   could list the rest would open a platform page (`/admin/users`) without
 *   editing a core file;
 * - a `tier` that is neither `'org'` nor a named tier already registered, and
 *   a page already listed for another tier: a page is in one tier;
 * - a `requires` that is not a switch key, and a page already listed with
 *   another requirement: a page needs one switch at most (t-1034).
 *
 * With `{ tier }` naming a named tier (t-999), the page opens to that tier's
 * holders as well as to the org's OWNER/ADMIN. With `{ requires }` (t-1034),
 * only to those of them whose org has that switch.
 *
 * Idempotent: listing a pattern twice for the same tier and requirement lists
 * it once.
 */
export function registerOrgTierAdminPage(
  pattern: string,
  options: OrgTierAdminPageOptions = {}
): void {
  const refuse = (why: string): never => {
    throw new TypeError(`registerOrgTierAdminPage: ${JSON.stringify(pattern)} ${why}`);
  };
  const problem = forkAdminPagePatternProblem(pattern);
  if (problem !== null) refuse(problem);
  // A page is in one class (#1456): no URL may be named by both.
  const everyViewer = [...appEveryViewerPages].find((p) => adminPagePatternsOverlap(p, pattern));
  if (everyViewer !== undefined) {
    refuse(
      `${everyViewer === pattern ? 'is already listed' : `names a URL ${JSON.stringify(everyViewer)} also names, which is listed`} as a page every admin viewer may open (registerEveryViewerAdminPage). A page is in one class: declare it once.`
    );
  }
  const tier = options.tier ?? 'org';
  if (tier !== 'org' && !namedTiers.has(tier)) {
    refuse(
      `declares tier ${JSON.stringify(tier)}, which is neither 'org' nor a tier registered with registerAdminTier() — register the tier before its pages.`
    );
  }
  const requires: unknown = options.requires;
  if (
    requires !== undefined &&
    (typeof requires !== 'string' || !ADMIN_REQUIRES_KEY_PATTERN.test(requires))
  ) {
    refuse(
      `requires ${JSON.stringify(requires)}, which is not a switch key — lower-case letters, digits and underscores, starting with a letter, as registerEntitlementSwitch() takes it.`
    );
  }
  if (appPages.has(pattern)) {
    const listed = appPageTiers.get(pattern) ?? 'org';
    if (listed !== tier) {
      refuse(
        `is already listed for tier ${JSON.stringify(listed)}. A page is in one tier: declare it once.`
      );
    }
    const listedRequires = appPageRequires.get(pattern);
    if (listedRequires === requires) return;
    refuse(
      `is already listed ${listedRequires === undefined ? 'requiring no switch' : `requiring ${JSON.stringify(listedRequires)}`}. A page needs one switch at most: declare it once.`
    );
  }
  appPages.add(pattern);
  appPagesView = null;
  if (tier !== 'org') {
    appPageTiers.set(pattern, tier);
    appPageTiersView = null;
  }
  if (typeof requires === 'string') {
    appPageRequires.set(pattern, requires);
    appPageRequiresView = null;
  }
}

/**
 * Why `pattern` cannot be one of the fork's admin pages, or `null` when it can:
 * the pattern rules {@link registerOrgTierAdminPage} and
 * {@link registerEveryViewerAdminPage} both hold a fork's page to.
 */
function forkAdminPagePatternProblem(pattern: unknown): string | null {
  if (typeof pattern !== 'string' || !pattern.startsWith('/admin/')) {
    return 'is not an admin page pattern — write the path under app/, starting /admin/.';
  }
  const segments = pattern.split('/').slice(2);
  if (!segments.every((s) => STATIC_SEGMENT.test(s) || DYNAMIC_SEGMENT.test(s))) {
    return 'is not an admin page pattern — write the path under app/ with literal and [x] segments only: no trailing slash, query, route group or catch-all.';
  }
  if (!STATIC_SEGMENT.test(segments[0])) {
    return 'starts with a dynamic segment, which would name every top-level admin page.';
  }
  if (CORE_ADMIN_SECTIONS.includes(segments[0])) {
    return `is inside /admin/${segments[0]}, which is core's — put the fork's pages in a section of its own.`;
  }
  return null;
}

/**
 * List one of the fork's admin pages as open to every viewer the console
 * admits (#1456): a platform admin, the org's OWNER/ADMIN, and a holder
 * of any named tier, as {@link EVERY_VIEWER_ADMIN_PAGES} is. Someone the
 * policy admits to no tier, an org MEMBER with no grant among them, is still
 * turned away.
 *
 * **Only a page whose read answers each viewer for themselves.** Every tier
 * holder opens it, so it may hold nothing one tier may see and another may
 * not, unless the route behind it narrows that to the caller. The page opens
 * the page only: each API route it calls still declares its own tier.
 *
 * Call it from `initAppOrgTierAdminPages()` in `lib/app/admin-tier.ts`, so a
 * throw part-way rolls it back with the rest. Takes one pattern and refuses
 * what {@link registerOrgTierAdminPage} refuses: anything but `/admin/` then
 * literal and `[x]` segments, a dynamic first segment, and a first segment in
 * {@link CORE_ADMIN_SECTIONS}. It also refuses a pattern naming a URL a page
 * listed as org-tier or for a named tier names, `[x]` included, and
 * {@link registerOrgTierAdminPage} refuses the reverse: a page is in one
 * class. Idempotent.
 *
 * The access explainer does not list such a page, as it does not list core's:
 * it lists the pages a tier opens, and this one needs none.
 *
 * Asked for in #1456. With nothing registered the console is unchanged.
 */
export function registerEveryViewerAdminPage(pattern: string): void {
  const refuse = (why: string): never => {
    throw new TypeError(`registerEveryViewerAdminPage: ${JSON.stringify(pattern)} ${why}`);
  };
  const problem = forkAdminPagePatternProblem(pattern);
  if (problem !== null) refuse(problem);
  // No URL may be named by both classes: an `[x]` here would otherwise open
  // a stricter page beside it to every tier holder, and the reverse.
  const listed = [...appPages].find((p) => adminPagePatternsOverlap(p, pattern));
  if (listed !== undefined) {
    const tier = appPageTiers.get(listed) ?? 'org';
    refuse(
      `${listed === pattern ? 'is already listed' : `names a URL ${JSON.stringify(listed)} also names, which is listed`} for tier ${JSON.stringify(tier)} (registerOrgTierAdminPage). A page is in one class: declare it once.`
    );
  }
  if (appEveryViewerPages.has(pattern)) return;
  appEveryViewerPages.add(pattern);
  appEveryViewerPagesView = null;
  everyViewerPagesView = null;
}

/**
 * The fork's every-viewer pages, without running its init. Read them through
 * `everyViewerAdminPages()` in `lib/auth/org-tier-admin-pages.ts`.
 *
 * @internal
 */
export function registeredAppEveryViewerAdminPages(): readonly string[] {
  appEveryViewerPagesView ??= Object.freeze([...appEveryViewerPages]);
  return appEveryViewerPagesView;
}

/**
 * Put the fork's every-viewer pages back to a list
 * {@link registeredAppEveryViewerAdminPages} returned: the init gate's
 * rollback, and the tests' reset.
 *
 * @internal
 */
export function restoreAppEveryViewerAdminPages(pages: readonly string[]): void {
  appEveryViewerPages.clear();
  for (const pattern of pages) appEveryViewerPages.add(pattern);
  appEveryViewerPagesView = null;
  everyViewerPagesView = null;
}

/**
 * Do two page patterns name a URL in common? The same number of segments, and
 * at each one the same literal or an `[x]` on either side.
 */
function adminPagePatternsOverlap(a: string, b: string): boolean {
  const left = segmentsOf(a);
  const right = segmentsOf(b);
  if (left.length !== right.length) return false;
  return left.every(
    (segment, i) =>
      segment === right[i] || isMatchedDynamicSegment(segment) || isMatchedDynamicSegment(right[i])
  );
}

/** Core's every-viewer pages, then the fork's registered in this realm. */
function everyViewerAdminPagesHere(): readonly string[] {
  everyViewerPagesView ??= Object.freeze([
    ...EVERY_VIEWER_ADMIN_PAGES,
    ...registeredAppEveryViewerAdminPages(),
  ]);
  return everyViewerPagesView;
}

/**
 * What the fork has registered so far, without running its init. For the init
 * gate in `lib/auth/org-tier-admin-pages.ts`; read the list through
 * `getAppOrgTierAdminPages()` there, which runs the init first. Every page an
 * org admin may open, so named-tier pages are in it too.
 *
 * @internal
 */
export function registeredAppOrgTierAdminPages(): readonly string[] {
  appPagesView ??= Object.freeze([...appPages]);
  return appPagesView;
}

/**
 * The fork's pages registered for a named tier, without running its init.
 * Read them through `namedTierAdminPages()` in `lib/auth/org-tier-admin-pages.ts`.
 *
 * @internal
 */
export function registeredAppNamedTierAdminPages(): readonly NamedTierAdminPage[] {
  appPageTiersView ??= Object.freeze(
    [...appPageTiers].map(([pattern, tier]) => Object.freeze({ pattern, tier }))
  );
  return appPageTiersView;
}

/**
 * The switch each of the fork's pages requires (t-1034), without running its
 * init. Read them through `adminPageRequirements()` in
 * `lib/auth/org-tier-admin-pages.ts`.
 *
 * @internal
 */
export function registeredAppAdminPageRequirements(): readonly AdminPageRequirement[] {
  appPageRequiresView ??= Object.freeze(
    [...appPageRequires].map(([pattern, requires]) => Object.freeze({ pattern, requires }))
  );
  return appPageRequiresView;
}

/**
 * Put the fork's registrations back to what {@link registeredAppOrgTierAdminPages},
 * {@link registeredAppNamedTierAdminPages} and
 * {@link registeredAppAdminPageRequirements} returned — the init gate's
 * rollback, and the tests' reset. A page whose tier is not in `tiers` is
 * listed as `'org'`, and one not in `requirements` requires no switch.
 *
 * @internal
 */
export function restoreAppOrgTierAdminPages(
  pages: readonly string[],
  tiers: readonly NamedTierAdminPage[] = [],
  requirements: readonly AdminPageRequirement[] = []
): void {
  appPages.clear();
  for (const pattern of pages) appPages.add(pattern);
  appPagesView = null;
  appPageTiers.clear();
  for (const { pattern, tier } of tiers) {
    if (appPages.has(pattern)) appPageTiers.set(pattern, tier);
  }
  appPageTiersView = null;
  appPageRequires.clear();
  for (const { pattern, requires } of requirements) {
    if (appPages.has(pattern)) appPageRequires.set(pattern, requires);
  }
  appPageRequiresView = null;
}

/**
 * The fork's named tiers, without running its init, in registration order.
 * Read them through `namedAdminTiers()` in `lib/auth/org-tier-admin-pages.ts`.
 *
 * @internal
 */
export function registeredNamedAdminTiers(): readonly (readonly [
  NamedAdminTier,
  RegisteredNamedAdminTier,
])[] {
  namedTiersView ??= Object.freeze(
    [...namedTiers].map(([name, definition]) => Object.freeze([name, definition] as const))
  );
  return namedTiersView;
}

/**
 * One named tier's definition, without running the fork's init: `undefined`
 * when none of that name is registered. Read it through `namedAdminTier()` in
 * `lib/auth/org-tier-admin-pages.ts`.
 *
 * @internal
 */
export function registeredNamedAdminTier(name: string): RegisteredNamedAdminTier | undefined {
  return namedTiers.get(name);
}

/**
 * Put the named tiers back to a list {@link registeredNamedAdminTiers}
 * returned — the init gate's rollback, and the tests' reset.
 *
 * @internal
 */
export function restoreNamedAdminTiers(
  tiers: readonly (readonly [NamedAdminTier, RegisteredNamedAdminTier])[]
): void {
  namedTiers.clear();
  for (const [name, definition] of tiers) namedTiers.set(name, definition);
  namedTiersView = null;
}

/**
 * The core sections a fork may keep platform-only (t-929): open to org admins
 * by default, and closable with {@link closeCoreOrgTierSection}. Closing one
 * removes its pages from the org-tier list, its nav items from an org
 * viewer's sidebar, and the tier from every route under `/api/v1/admin/<section>/`,
 * so the pages, the nav and the routes stay in step.
 *
 * Orchestration only. Members, AI keys and Support access are not here: an org
 * admin needs Members to invite their own people, AI keys are the org's own
 * accounts with a vendor, and Support access is the org's consent to the vendor. Their routes (`/api/v1/orgs/[id]/…`) are admitted by
 * the policy's org arm, not by a declared tier, so closing their pages would
 * leave the API open anyway. `/admin` itself is in no section and stays open,
 * so it can send an org admin to their landing.
 */
export const CLOSABLE_CORE_ORG_TIER_SECTIONS = Object.freeze(['orchestration'] as const);

/** A core section a fork may close to org admins. */
export type ClosableCoreOrgTierSection = (typeof CLOSABLE_CORE_ORG_TIER_SECTIONS)[number];

/** The core sections the fork closed to org admins, in registration order. */
const closedSections = new Set<ClosableCoreOrgTierSection>();
/** {@link closedSections} as a frozen array, rebuilt only after it changes. */
let closedSectionsView: readonly ClosableCoreOrgTierSection[] | null = null;

/**
 * Keep one of core's org-tier sections platform-only on this install. For a
 * fork whose customers are clients of a finished product, where the
 * orchestration layer is the vendor's, not the customer's.
 *
 * Call it from `initAppOrgTierAdminPages()` in `lib/app/admin-tier.ts`, beside
 * any pages the fork lists, so a throw part-way rolls both back. The section's
 * pages, nav items and routes then admit a platform admin and nobody else,
 * exactly as an undeclared surface does. A platform admin's console is
 * unchanged.
 *
 * Throws on a name that is not in {@link CLOSABLE_CORE_ORG_TIER_SECTIONS}, so a
 * typo closes nothing and the init gate logs why. Idempotent.
 *
 * Closing `orchestration` also closes the default landing for an org admin
 * (`/admin/orchestration`); with no landing named in `lib/app/admin-landing.ts`
 * they land on Members instead.
 */
export function closeCoreOrgTierSection(section: ClosableCoreOrgTierSection): void {
  if (!(CLOSABLE_CORE_ORG_TIER_SECTIONS as readonly unknown[]).includes(section)) {
    throw new TypeError(
      `closeCoreOrgTierSection: ${JSON.stringify(section)} is not a core section a fork may close. Use one of: ${CLOSABLE_CORE_ORG_TIER_SECTIONS.join(', ')}.`
    );
  }
  if (closedSections.has(section)) return;
  closedSections.add(section);
  closedSectionsView = null;
}

/**
 * What the fork has closed so far, without running its init. For the init
 * gate in `lib/auth/org-tier-admin-pages.ts`; read it through
 * `closedCoreOrgTierSections()` there, which runs the init first.
 *
 * @internal
 */
export function registeredClosedCoreOrgTierSections(): readonly ClosableCoreOrgTierSection[] {
  closedSectionsView ??= Object.freeze([...closedSections]);
  return closedSectionsView;
}

/**
 * Put the closed sections back to a list {@link registeredClosedCoreOrgTierSections}
 * returned — the init gate's rollback, and the tests' reset.
 *
 * @internal
 */
export function restoreClosedCoreOrgTierSections(
  sections: readonly ClosableCoreOrgTierSection[]
): void {
  closedSections.clear();
  for (const section of sections) closedSections.add(section);
  closedSectionsView = null;
}

/**
 * The admin section a page or admin API path is in: `orchestration` for
 * `/admin/orchestration/agents` and `/api/v1/admin/orchestration/agents`.
 * `null` for `/admin` itself and for anything outside the admin tree.
 */
export function adminSectionOf(path: string | null | undefined): string | null {
  if (!path) return null;
  const match = /^(?:\/api\/v1)?\/admin\/([^/?#]+)/.exec(path);
  return match ? match[1] : null;
}

/** The page patterns left once the closed sections' pages are taken out. */
export function withoutClosedSections(
  pages: readonly string[],
  closed: readonly string[]
): readonly string[] {
  if (closed.length === 0) return pages;
  return pages.filter((pattern) => {
    const section = adminSectionOf(pattern);
    return section === null || !closed.includes(section);
  });
}

/**
 * The tier an admin API route acts with: what it declared, unless its section
 * is closed (t-929). With a section closed and no pathname to judge, the
 * route is the platform's — an unknown route is the one that must not open.
 * With nothing closed, the declaration is returned as it is.
 */
export function effectiveRouteTier(
  declared: DeclaredAdminTier | undefined,
  pathname: string | null | undefined,
  closed: readonly string[]
): DeclaredAdminTier | undefined {
  if (!declared || closed.length === 0) return declared;
  if (!pathname) return undefined;
  const raw = adminSectionOf(pathname);
  if (raw === null) return declared;
  // Judged decoded: `/api/v1/admin/%6Frchestration/…` names the same section.
  // Next 16 does not route that spelling to the handler today, but a rewrite
  // or a later router might, and the raw string would not match. Only the
  // section segment is decoded, so a stray `%` deeper in the path (an id) is
  // not mistaken for a closed section; a section segment that will not
  // decode is one this cannot judge, so it opens nothing.
  let section: string;
  try {
    section = decodeURIComponent(raw).split('/')[0];
  } catch {
    return undefined;
  }
  return closed.includes(section) ? undefined : declared;
}

/**
 * Admin API handlers declared `tier: 'org'`, as `path#METHOD`. Documentation
 * the roster test holds to the tree, not a list anything reads at runtime:
 * the declaration at the call site is what the guard acts on. Core's alone; a
 * fork's go in `APP_ORG_TIER_ADMIN_ROUTES` (`lib/app/admin-tier-routes.ts`).
 */
export const ORG_TIER_ADMIN_ROUTES: readonly string[] = Object.freeze([
  'app/api/v1/admin/orchestration/agent-profiles/route.ts#GET',
  'app/api/v1/admin/orchestration/agents/[id]/capabilities/[capId]/route.ts#DELETE',
  'app/api/v1/admin/orchestration/agents/[id]/capabilities/[capId]/route.ts#PATCH',
  'app/api/v1/admin/orchestration/agents/[id]/capabilities/route.ts#GET',
  'app/api/v1/admin/orchestration/agents/[id]/capabilities/route.ts#POST',
  'app/api/v1/admin/orchestration/agents/[id]/capabilities/usage/route.ts#GET',
  'app/api/v1/admin/orchestration/agents/[id]/clone/route.ts#POST',
  'app/api/v1/admin/orchestration/agents/[id]/embed-tokens/[tokenId]/route.ts#DELETE',
  'app/api/v1/admin/orchestration/agents/[id]/embed-tokens/[tokenId]/route.ts#PATCH',
  'app/api/v1/admin/orchestration/agents/[id]/embed-tokens/route.ts#GET',
  'app/api/v1/admin/orchestration/agents/[id]/embed-tokens/route.ts#POST',
  'app/api/v1/admin/orchestration/agents/[id]/evaluation-trend/route.ts#GET',
  'app/api/v1/admin/orchestration/agents/[id]/instructions-history/route.ts#GET',
  'app/api/v1/admin/orchestration/agents/[id]/instructions-revert/route.ts#POST',
  'app/api/v1/admin/orchestration/agents/[id]/invite-tokens/[tokenId]/route.ts#DELETE',
  'app/api/v1/admin/orchestration/agents/[id]/invite-tokens/route.ts#GET',
  'app/api/v1/admin/orchestration/agents/[id]/invite-tokens/route.ts#POST',
  'app/api/v1/admin/orchestration/agents/[id]/quarantined-capabilities/route.ts#GET',
  'app/api/v1/admin/orchestration/agents/[id]/route.ts#DELETE',
  'app/api/v1/admin/orchestration/agents/[id]/route.ts#GET',
  'app/api/v1/admin/orchestration/agents/[id]/route.ts#PATCH',
  'app/api/v1/admin/orchestration/agents/[id]/versions/[versionId]/restore/route.ts#POST',
  'app/api/v1/admin/orchestration/agents/[id]/versions/[versionId]/route.ts#GET',
  'app/api/v1/admin/orchestration/agents/[id]/versions/route.ts#GET',
  'app/api/v1/admin/orchestration/agents/[id]/widget-config/route.ts#GET',
  'app/api/v1/admin/orchestration/agents/[id]/widget-config/route.ts#PATCH',
  'app/api/v1/admin/orchestration/agents/bulk/route.ts#POST',
  'app/api/v1/admin/orchestration/agents/compare/route.ts#GET',
  'app/api/v1/admin/orchestration/agents/export/route.ts#POST',
  'app/api/v1/admin/orchestration/agents/import/route.ts#POST',
  'app/api/v1/admin/orchestration/agents/route.ts#GET',
  'app/api/v1/admin/orchestration/agents/route.ts#POST',
  'app/api/v1/admin/orchestration/analytics/content-gaps/route.ts#GET',
  'app/api/v1/admin/orchestration/analytics/engagement/route.ts#GET',
  'app/api/v1/admin/orchestration/analytics/feedback/route.ts#GET',
  'app/api/v1/admin/orchestration/analytics/topics/route.ts#GET',
  'app/api/v1/admin/orchestration/analytics/unanswered/route.ts#GET',
  'app/api/v1/admin/orchestration/approvals/history/route.ts#GET',
  'app/api/v1/admin/orchestration/capabilities/route.ts#GET',
  'app/api/v1/admin/orchestration/chat/stream/route.ts#POST',
  'app/api/v1/admin/orchestration/chat/transcribe/route.ts#POST',
  'app/api/v1/admin/orchestration/conversations/[id]/messages/route.ts#GET',
  'app/api/v1/admin/orchestration/conversations/[id]/provenance.md/route.ts#GET',
  'app/api/v1/admin/orchestration/conversations/[id]/provenance/route.ts#GET',
  'app/api/v1/admin/orchestration/conversations/[id]/route.ts#DELETE',
  'app/api/v1/admin/orchestration/conversations/[id]/route.ts#GET',
  'app/api/v1/admin/orchestration/conversations/[id]/route.ts#PATCH',
  'app/api/v1/admin/orchestration/conversations/export/route.ts#GET',
  'app/api/v1/admin/orchestration/conversations/route.ts#GET',
  'app/api/v1/admin/orchestration/conversations/search/route.ts#GET',
  'app/api/v1/admin/orchestration/costs/alerts/route.ts#GET',
  'app/api/v1/admin/orchestration/costs/route.ts#GET',
  'app/api/v1/admin/orchestration/costs/summary/route.ts#GET',
  'app/api/v1/admin/orchestration/embedding-models/route.ts#GET',
  'app/api/v1/admin/orchestration/evaluations/[id]/complete/route.ts#POST',
  'app/api/v1/admin/orchestration/evaluations/[id]/logs/route.ts#GET',
  'app/api/v1/admin/orchestration/evaluations/[id]/rescore/route.ts#POST',
  'app/api/v1/admin/orchestration/evaluations/[id]/route.ts#GET',
  'app/api/v1/admin/orchestration/evaluations/[id]/route.ts#PATCH',
  'app/api/v1/admin/orchestration/evaluations/datasets/[id]/capture/route.ts#POST',
  'app/api/v1/admin/orchestration/evaluations/datasets/[id]/cases/[position]/route.ts#PATCH',
  'app/api/v1/admin/orchestration/evaluations/datasets/[id]/generate-cases/commit/route.ts#POST',
  'app/api/v1/admin/orchestration/evaluations/datasets/[id]/generate-cases/route.ts#POST',
  'app/api/v1/admin/orchestration/evaluations/datasets/[id]/route.ts#GET',
  'app/api/v1/admin/orchestration/evaluations/datasets/generate-from-description/commit/route.ts#POST',
  'app/api/v1/admin/orchestration/evaluations/datasets/generate-from-description/route.ts#POST',
  'app/api/v1/admin/orchestration/evaluations/datasets/route.ts#GET',
  'app/api/v1/admin/orchestration/evaluations/datasets/route.ts#POST',
  'app/api/v1/admin/orchestration/evaluations/graders/route.ts#GET',
  'app/api/v1/admin/orchestration/evaluations/route.ts#GET',
  'app/api/v1/admin/orchestration/evaluations/route.ts#POST',
  'app/api/v1/admin/orchestration/evaluations/runs/[id]/cancel/route.ts#POST',
  'app/api/v1/admin/orchestration/evaluations/runs/[id]/cases/route.ts#GET',
  'app/api/v1/admin/orchestration/evaluations/runs/[id]/route.ts#GET',
  'app/api/v1/admin/orchestration/evaluations/runs/estimate/route.ts#POST',
  'app/api/v1/admin/orchestration/evaluations/runs/route.ts#GET',
  'app/api/v1/admin/orchestration/evaluations/runs/route.ts#POST',
  'app/api/v1/admin/orchestration/executions/[id]/approve/route.ts#POST',
  'app/api/v1/admin/orchestration/executions/[id]/cancel/route.ts#POST',
  'app/api/v1/admin/orchestration/executions/[id]/live/route.ts#GET',
  'app/api/v1/admin/orchestration/executions/[id]/reject/route.ts#POST',
  'app/api/v1/admin/orchestration/executions/[id]/report.md/route.ts#GET',
  'app/api/v1/admin/orchestration/executions/[id]/rerun/route.ts#POST',
  'app/api/v1/admin/orchestration/executions/[id]/retry-step/route.ts#POST',
  'app/api/v1/admin/orchestration/executions/[id]/review/route.ts#POST',
  'app/api/v1/admin/orchestration/executions/[id]/route.ts#GET',
  'app/api/v1/admin/orchestration/executions/[id]/status/route.ts#GET',
  'app/api/v1/admin/orchestration/executions/route.ts#GET',
  'app/api/v1/admin/orchestration/experiments/[id]/compare/route.ts#GET',
  'app/api/v1/admin/orchestration/experiments/[id]/route.ts#DELETE',
  'app/api/v1/admin/orchestration/experiments/[id]/route.ts#PATCH',
  'app/api/v1/admin/orchestration/experiments/[id]/run/route.ts#POST',
  'app/api/v1/admin/orchestration/experiments/[id]/verdicts/route.ts#POST',
  'app/api/v1/admin/orchestration/experiments/route.ts#GET',
  'app/api/v1/admin/orchestration/experiments/route.ts#POST',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/agents/route.ts#GET',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/chunks/route.ts#GET',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/cleanup/changes/[changeId]/accept/route.ts#POST',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/cleanup/changes/[changeId]/reject/route.ts#POST',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/cleanup/changes/[changeId]/route.ts#GET',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/cleanup/finalise/route.ts#POST',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/cleanup/lock/route.ts#DELETE',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/cleanup/lock/route.ts#GET',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/cleanup/lock/route.ts#POST',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/cleanup/revisions/[version]/restore/route.ts#POST',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/cleanup/revisions/[version]/route.ts#GET',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/cleanup/revisions/route.ts#GET',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/cleanup/section/refine/route.ts#POST',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/cleanup/section/route.ts#POST',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/confirm/route.ts#POST',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/download/route.ts#GET',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/enrich-keywords/route.ts#POST',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/rechunk/route.ts#POST',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/retry/route.ts#POST',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/route.ts#DELETE',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/route.ts#GET',
  'app/api/v1/admin/orchestration/knowledge/documents/[id]/route.ts#PATCH',
  'app/api/v1/admin/orchestration/knowledge/documents/bulk/route.ts#POST',
  'app/api/v1/admin/orchestration/knowledge/documents/fetch-url/route.ts#POST',
  'app/api/v1/admin/orchestration/knowledge/documents/route.ts#GET',
  'app/api/v1/admin/orchestration/knowledge/documents/route.ts#POST',
  'app/api/v1/admin/orchestration/knowledge/embed/route.ts#POST',
  'app/api/v1/admin/orchestration/knowledge/embedding-status/route.ts#GET',
  'app/api/v1/admin/orchestration/knowledge/embeddings/route.ts#GET',
  'app/api/v1/admin/orchestration/knowledge/graph/route.ts#GET',
  'app/api/v1/admin/orchestration/knowledge/search/route.ts#POST',
  'app/api/v1/admin/orchestration/knowledge/tags/[id]/route.ts#GET',
  'app/api/v1/admin/orchestration/knowledge/tags/route.ts#GET',
  'app/api/v1/admin/orchestration/mcp/keys/[id]/rotate/route.ts#POST',
  'app/api/v1/admin/orchestration/mcp/keys/[id]/route.ts#PATCH',
  'app/api/v1/admin/orchestration/mcp/keys/route.ts#GET',
  'app/api/v1/admin/orchestration/mcp/keys/route.ts#POST',
  'app/api/v1/admin/orchestration/models/route.ts#GET',
  'app/api/v1/admin/orchestration/observability/dashboard-stats/route.ts#GET',
  'app/api/v1/admin/orchestration/provider-models/route.ts#GET',
  'app/api/v1/admin/orchestration/providers/[id]/test-model/route.ts#POST',
  'app/api/v1/admin/orchestration/providers/[id]/test/route.ts#POST',
  'app/api/v1/admin/orchestration/providers/route.ts#GET',
  'app/api/v1/admin/orchestration/triggers/[id]/route.ts#DELETE',
  'app/api/v1/admin/orchestration/triggers/[id]/route.ts#GET',
  'app/api/v1/admin/orchestration/triggers/[id]/route.ts#PATCH',
  'app/api/v1/admin/orchestration/triggers/route.ts#GET',
  'app/api/v1/admin/orchestration/triggers/route.ts#POST',
  'app/api/v1/admin/orchestration/webhooks/[id]/deliveries/route.ts#GET',
  'app/api/v1/admin/orchestration/webhooks/[id]/route.ts#DELETE',
  'app/api/v1/admin/orchestration/webhooks/[id]/route.ts#GET',
  'app/api/v1/admin/orchestration/webhooks/[id]/route.ts#PATCH',
  'app/api/v1/admin/orchestration/webhooks/[id]/test/route.ts#POST',
  'app/api/v1/admin/orchestration/webhooks/deliveries/[id]/retry/route.ts#POST',
  'app/api/v1/admin/orchestration/webhooks/deliveries/[id]/route.ts#DELETE',
  'app/api/v1/admin/orchestration/webhooks/dlq/replay/route.ts#POST',
  'app/api/v1/admin/orchestration/webhooks/dlq/route.ts#GET',
  'app/api/v1/admin/orchestration/webhooks/route.ts#GET',
  'app/api/v1/admin/orchestration/webhooks/route.ts#POST',
  'app/api/v1/admin/orchestration/workflows/[id]/cost-estimate/route.ts#GET',
  'app/api/v1/admin/orchestration/workflows/[id]/cost-estimate/route.ts#POST',
  'app/api/v1/admin/orchestration/workflows/[id]/discard-draft/route.ts#POST',
  'app/api/v1/admin/orchestration/workflows/[id]/dry-run/route.ts#POST',
  'app/api/v1/admin/orchestration/workflows/[id]/execute/route.ts#POST',
  'app/api/v1/admin/orchestration/workflows/[id]/publish/route.ts#POST',
  'app/api/v1/admin/orchestration/workflows/[id]/rollback/route.ts#POST',
  'app/api/v1/admin/orchestration/workflows/[id]/route.ts#DELETE',
  'app/api/v1/admin/orchestration/workflows/[id]/route.ts#GET',
  'app/api/v1/admin/orchestration/workflows/[id]/route.ts#PATCH',
  'app/api/v1/admin/orchestration/workflows/[id]/save-as-template/route.ts#POST',
  'app/api/v1/admin/orchestration/workflows/[id]/schedules/[scheduleId]/route.ts#DELETE',
  'app/api/v1/admin/orchestration/workflows/[id]/schedules/[scheduleId]/route.ts#PATCH',
  'app/api/v1/admin/orchestration/workflows/[id]/schedules/route.ts#GET',
  'app/api/v1/admin/orchestration/workflows/[id]/schedules/route.ts#POST',
  'app/api/v1/admin/orchestration/workflows/[id]/versions/route.ts#GET',
  'app/api/v1/admin/orchestration/workflows/route.ts#GET',
  'app/api/v1/admin/orchestration/workflows/route.ts#POST',
  'app/api/v1/admin/orchestration/workflows/templates/route.ts#GET',
  'app/api/v1/admin/waitlist/[id]/invite/route.ts#POST',
  'app/api/v1/admin/waitlist/[id]/route.ts#DELETE',
  'app/api/v1/admin/waitlist/[id]/route.ts#PATCH',
  'app/api/v1/admin/waitlist/counts/route.ts#GET',
  'app/api/v1/admin/waitlist/export/route.ts#GET',
  'app/api/v1/admin/waitlist/invite/route.ts#POST',
  'app/api/v1/admin/waitlist/lists/[key]/route.ts#PATCH',
  'app/api/v1/admin/waitlist/route.ts#GET',
]);

/**
 * The request header `proxy.ts` writes with the request's pathname, so the
 * admin layout — which Next.js does not hand a pathname — can tell which page
 * it is wrapping. The proxy is its sole writer: it sets it on every request it
 * forwards, overwriting whatever a client sent.
 */
export const ADMIN_PATHNAME_HEADER = 'x-sunrise-pathname';

/** Does one route pattern name this pathname? Segment for segment; `[x]` takes any one segment. */
export function matchesAdminPagePattern(pattern: string, pathname: string): boolean {
  const want = segmentsOf(pattern);
  const got = segmentsOf(pathname);
  if (want.length !== got.length) return false;
  return want.every((segment, i) =>
    isMatchedDynamicSegment(segment) ? got[i] !== '' : segment === got[i]
  );
}

/**
 * A pattern segment the matcher reads as `[x]`, taking any one segment. The
 * one test both {@link matchesAdminPagePattern} and the specificity ranking
 * use, so the two cannot disagree about which segments are dynamic. Broader
 * than the registrar's own rule, because core's list is not run through it.
 */
function isMatchedDynamicSegment(segment: string): boolean {
  return /^\[[^.[\]]+\]$/.test(segment);
}

function segmentsOf(path: string): string[] {
  return path.replace(/\/+$/, '').split('/').slice(1);
}

/**
 * The tier a page declares, or `null` for the platform's. A missing pathname
 * is the platform's too: an unknown page is the one that must not open.
 *
 * Judges against the list it is handed, which has no default: a default of
 * core's list alone would silently leave out the fork's. The server reads the
 * whole list from `orgTierAdminPages()` (`lib/auth/org-tier-admin-pages.ts`);
 * a client component is handed it by the layout.
 */
export function adminPageTier(
  pathname: string | null | undefined,
  pages: readonly string[]
): AdminTier | null {
  if (!pathname) return null;
  // One matcher with adminPageTierOf(): any pattern naming the page means a
  // most specific one exists.
  return mostSpecificAdminPagePattern(pathname, pages) === null ? null : 'org';
}

/**
 * Is pattern `a` more specific than `b`, as Next.js routes them? At the first
 * segment where one is literal and the other `[x]`, the literal wins. Both are
 * assumed to name the same pathname, so they have the same length.
 */
function moreSpecific(a: string, b: string): boolean {
  const as = segmentsOf(a);
  const bs = segmentsOf(b);
  for (let i = 0; i < as.length; i += 1) {
    const aDynamic = isMatchedDynamicSegment(as[i]);
    const bDynamic = isMatchedDynamicSegment(bs[i]);
    if (aDynamic !== bDynamic) return bDynamic;
  }
  return false;
}

/**
 * The pattern that names this pathname as Next.js would serve it: of every
 * listed pattern that matches, the most specific. `null` when none does.
 */
export function mostSpecificAdminPagePattern(
  pathname: string,
  pages: readonly string[]
): string | null {
  let best: string | null = null;
  for (const pattern of pages) {
    if (!matchesAdminPagePattern(pattern, pathname)) continue;
    if (best === null || moreSpecific(pattern, best)) best = pattern;
  }
  return best;
}

/**
 * The tier of the page at this pathname: `'org'`, the named tier the fork
 * registered it for (t-999), or `null` for the platform's.
 *
 * Unlike {@link adminPageTier}, which says whether an org admin may open the
 * page, this says WHICH tier it is in, so it resolves the pathname to the one
 * pattern Next.js serves it by. Without that, a holder of a tier whose page is
 * `/admin/designs/[id]` would be let into an `'org'` page beside it,
 * `/admin/designs/settings`, because the `[id]` pattern names its URL too.
 * Judges against the lists it is handed — every org-tier pattern, and the
 * named-tier ones among them (`named` is a subset of `pages`, as
 * `orgTierAdminPages()` and `namedTierAdminPages()` return them) — for the
 * reason {@link adminPageTier} does.
 */
export function adminPageTierOf(
  pathname: string | null | undefined,
  pages: readonly string[],
  named: readonly NamedTierAdminPage[]
): DeclaredAdminTier | null {
  if (!pathname) return null;
  const pattern = mostSpecificAdminPagePattern(pathname, pages);
  if (pattern === null) return null;
  return named.find((p) => p.pattern === pattern)?.tier ?? 'org';
}

/**
 * The switch the page at this pathname requires (t-1034), or `null` when it
 * requires none. Resolved to the one pattern Next.js serves the pathname by,
 * as {@link adminPageTierOf} resolves its tier, so a requirement on
 * `/admin/leads/[id]` does not reach a literal page beside it. Judges against
 * the lists it is handed: every org-tier pattern, and the requirements among
 * them (`adminPageRequirements()` in `lib/auth/org-tier-admin-pages.ts`).
 */
export function adminPageRequirementOf(
  pathname: string | null | undefined,
  pages: readonly string[],
  requirements: readonly AdminPageRequirement[]
): string | null {
  if (!pathname || requirements.length === 0) return null;
  const pattern = mostSpecificAdminPagePattern(pathname, pages);
  if (pattern === null) return null;
  return requirements.find((r) => r.pattern === pattern)?.requires ?? null;
}

/**
 * Does this reach take in a surface of that tier, needing that switch? A
 * surface with no tier is the platform's. A platform reach takes in every
 * surface, switches or not; any other takes in one that requires a switch
 * only when the policy admitted it to that tier and switch
 * ({@link AdminReach}'s `switchesMet`).
 */
export function reachesTier(
  reach: AdminReach,
  surface: DeclaredAdminTier | null | undefined,
  requires?: string | null
): boolean {
  if (reach === 'platform') return true;
  if (surface === null || surface === undefined) return false;
  if (!reach.tiers.includes(surface)) return false;
  if (requires === null || requires === undefined) return true;
  return (reach.switchesMet ?? []).some(
    (grant) => grant.tier === surface && grant.requires === requires
  );
}

/**
 * A switch the viewer's org lacks whose app asked for surfaces requiring it
 * to be shown locked rather than hidden (`whenLacking: 'lock'`, §135
 * t-1053), as the layout read it and handed it down. Plain data, like
 * {@link AdminReach}.
 */
export interface LockedAdminSwitch {
  readonly requires: string;
  /** The switch's label, to name what is closed. */
  readonly label: string;
  /** What the refusal says: the app's `refusalMessage`, or the platform's sentence. */
  readonly message: string;
  /** Where the org can get it, or `null` when the app gave none. */
  readonly upgradeUrl: string | null;
}

/**
 * The locked switch that closes a surface of this tier, requiring this switch,
 * to this reach (t-1053): set only when the reach takes in the tier and the
 * switch is the one thing missing, and the switch is in `locked`. `null` when
 * the surface opens, when it is closed for another reason (it is then hidden
 * as before), and when the switch is one the app hides.
 */
export function lockedSwitchFor(
  reach: AdminReach,
  surface: DeclaredAdminTier | null | undefined,
  requires: string | null | undefined,
  locked: readonly LockedAdminSwitch[]
): LockedAdminSwitch | null {
  if (requires === null || requires === undefined || locked.length === 0) return null;
  if (reachesTier(reach, surface, requires) || !reachesTier(reach, surface)) return null;
  return locked.find((l) => l.requires === requires) ?? null;
}

/**
 * The locked switch that closes the page at this pathname to this reach, or
 * `null`: the layout and the gate show such a page locked, with what the app
 * said, rather than send the viewer to their landing. Judged with
 * {@link reachesAdminPage}'s inputs, so a page that opens is never locked.
 */
export function lockedAdminPageOf(
  reach: AdminReach,
  pathname: string | null | undefined,
  pageTier: DeclaredAdminTier | null,
  pageRequires: string | null,
  locked: readonly LockedAdminSwitch[]
): LockedAdminSwitch | null {
  if (reachesAdminPage(reach, pathname, pageTier, pageRequires)) return null;
  return lockedSwitchFor(reach, pageTier, pageRequires, locked);
}

/** The console's index, which sends each viewer to their landing and shows nothing itself. */
export const ADMIN_INDEX_PATH = '/admin';

/**
 * May a viewer with this reach open the page at this pathname, whose tier is
 * `pageTier` ({@link adminPageTierOf}) and which requires `pageRequires`
 * ({@link adminPageRequirementOf}, t-1034)? The layout's answer on a full
 * load and the gate's on every in-app navigation, so the two agree.
 *
 * Two pages are answered apart. A page {@link EVERY_VIEWER_ADMIN_PAGES} lists
 * opens to any reach that holds a tier (t-1091), and to a platform one; a
 * reach of nothing is refused it like any other. And `/admin` itself, for a
 * holder of named tiers with a landing: it is an `'org'` page so that it can
 * send an org admin on, and it renders nothing — it redirects — so letting a
 * holder in sends them to their landing rather than turning them away.
 *
 * `everyViewerPages` is the every-viewer list to judge by: core's and the
 * fork's as the layout read them (#1456). Left out, it is what this
 * realm registered, which in the browser is core's alone.
 */
export function reachesAdminPage(
  reach: AdminReach,
  pathname: string | null | undefined,
  pageTier: DeclaredAdminTier | null,
  pageRequires: string | null = null,
  everyViewerPages?: readonly string[]
): boolean {
  if (reachesTier(reach, pageTier, pageRequires)) return true;
  if (
    reach !== 'platform' &&
    reach.tiers.length > 0 &&
    isEveryViewerAdminPage(pathname, everyViewerPages)
  ) {
    return true;
  }
  return (
    reach !== 'platform' &&
    reach.landing !== null &&
    // As the matcher reads it: `/admin/` is the index too.
    pathname?.replace(/\/+$/, '') === ADMIN_INDEX_PATH
  );
}
