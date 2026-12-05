/**
 * Admin nav registry (fork-readiness seam).
 *
 * Lets an app built on Sunrise add its own admin sidebar sections without
 * editing `components/admin/admin-sidebar.tsx`. The sidebar renders the core
 * sections followed by everything registered here.
 *
 * **Registration must be synchronous and module-import-time.** The sidebar is
 * a `'use client'` component that reads this registry during render — it is NOT
 * async and does not fetch. An app registers its sections at import time (the
 * same place it wires capabilities / erasure hooks), so the registry is fully
 * populated before the sidebar first renders, on both server and client. Do
 * NOT make registration async or DB-driven; that would force the sidebar
 * itself to become async, a far larger change.
 *
 * Sections are keyed by `title`, so re-registration under HMR or repeated
 * module imports replaces rather than duplicates — mirroring the
 * capability / erasure-hook registries.
 *
 * @see components/admin/admin-sidebar.tsx — the consumer that renders these
 */

import type { ComponentType, ReactNode } from 'react';
import type { DeclaredAdminTier } from '@/lib/auth/admin-tier';

/** A single navigable link in the admin sidebar. */
export interface NavItem {
  href: string;
  label: string;
  icon: ComponentType<{ className?: string }>;
  description: string;
  /** When true, the item is active only on an exact pathname match. */
  exact?: boolean;
  /** Optional numeric badge (e.g. pending-approval count). */
  badge?: number;
  /**
   * `'org'` when the page this links to is an org-tier surface (§111 t-810),
   * so the sidebar shows it to an org OWNER/ADMIN as well as a platform admin.
   * Absent — every item that has not opted in, a fork's included — the item
   * is the platform's, and an org admin does not see it.
   *
   * This decides what the sidebar SHOWS, not what opens: the page must also
   * be listed in `ORG_TIER_ADMIN_PAGES` (`lib/auth/admin-tier.ts`), and the
   * routes it calls declared `withAdminAuth(…, { tier: 'org' })`. An item
   * marked here over a page that is not is a link an org admin follows to a
   * redirect.
   *
   * A fork's item may carry one of its named tiers instead (t-999), over a
   * page registered for that tier: the sidebar then shows it to that tier's
   * holders as well as to org admins.
   */
  tier?: DeclaredAdminTier;
  /**
   * The entitlement switch the page this links to needs (§135 t-1034), by its
   * key: the sidebar hides the item from an org admin or tier holder whose
   * org lacks it. A platform admin sees it either way. Only beside a `tier`,
   * since a platform item is shown to platform admins alone, whom switches do
   * not limit; the roster test fails on one without a tier, and on one naming
   * a switch the app does not register. Give the page and its routes the same
   * `requires`: hiding the item opens or closes nothing.
   */
  requires?: string;
}

/** A collapsible group of items nested inside a section. */
export interface NavSubgroup {
  label: string;
  icon?: ComponentType<{ className?: string }>;
  items: NavItem[];
}

/**
 * A top-level sidebar section. A section holds either a flat `items` list or
 * `subgroups` (collapsible nested groups) — the core "AI Orchestration"
 * section uses subgroups; most use `items`.
 */
export interface NavSection {
  title: string;
  /**
   * Optional custom-rendered header for this section. When set, the sidebar
   * renders this node in place of the default uppercase `title` label (e.g. a
   * fork's brand wordmark). `title` is still required — it remains the React
   * key, the registry's dedupe key, and the section heading's accessible name,
   * so a custom node can never degrade a11y.
   */
  titleNode?: ReactNode;
  items?: NavItem[];
  subgroups?: NavSubgroup[];
}

const appSections = new Map<string, NavSection>();

/**
 * Register an admin nav section. Call at module-import time. Idempotent by
 * `title` — re-registering the same title replaces the prior section (safe
 * under HMR / repeated module imports). App sections render after the core
 * sections, in first-registration order.
 *
 * Use a `title` distinct from the core sidebar sections ("Overview",
 * "Management", "AI Orchestration", "System"). The sidebar keys rendered
 * sections by `title`, and the dedupe here spans app sections only — a title
 * that collides with a core section yields two siblings with the same React key.
 */
export function registerNavSection(section: NavSection): void {
  appSections.set(section.title, section);
}

/** All registered app sections, in first-registration order. */
export function getRegisteredNavSections(): NavSection[] {
  return [...appSections.values()];
}

/**
 * A folding group inside an arranged group, as `NavSubgroup` is inside a
 * section: the pages it holds, by `href`, in the order drawn.
 */
export interface NavArrangementSubgroup {
  label: string;
  icon?: ComponentType<{ className?: string }>;
  hrefs: readonly string[];
}

/**
 * One group of the app's own arrangement of the admin sidebar (#1391): a
 * heading and the pages under it, by `href`, core's or the app's.
 */
export interface NavArrangementGroup {
  /** The heading, and the React key. Distinct from every other group's. */
  title: string;
  /** Drawn in place of the uppercase `title`, as on `NavSection`. */
  titleNode?: ReactNode;
  /**
   * `'staff'`: drawn for a platform viewer only (`reach === 'platform'`).
   * This hides the GROUP, never a page: for anyone else, the pages it holds
   * that they may open still show, in the trailing sections.
   */
  audience?: 'staff';
  /** The pages drawn as plain items, in this order. */
  hrefs?: readonly string[];
  /** Folding groups drawn after `hrefs`, as subgroups are. */
  subgroups?: readonly NavArrangementSubgroup[];
}

/**
 * The app's arrangement of the admin sidebar (#1391). Its pinned pages are
 * drawn first, with no heading (#1454), then its groups, in order. It moves
 * pages; it never decides who sees them: the sidebar's viewer, mode,
 * capability and lock rules run first, and the
 * arrangement places only what they left. A page it names that the viewer
 * may not open is skipped, and a group left empty is not drawn.
 *
 * Nothing is dropped unless named in `omit`: every page it neither places nor
 * omits stays in its own section, after the arranged groups, so a page a
 * later Sunrise release adds still shows. A page named twice is drawn where it
 * is first named.
 */
export interface NavArrangement {
  groups: readonly NavArrangementGroup[];
  /**
   * Pages, by `href`, drawn before every group with no heading over them
   * (#1454): a launchpad such as the app's Home, alone at the top. They pass
   * the same rules as any page the arrangement places: one the viewer may
   * not open is skipped, and one also in `omit` is drawn nowhere. A pinned
   * page counts as placed, so no group draws it again and it is not left in
   * its own section. They come first in the collapsed rail, the phone menu
   * and Go to too, since those draw the same list.
   */
  pinned?: readonly string[];
  /**
   * Pages, by `href`, left out of the sidebar and its Go to filter (#1420):
   * usually core pages the app has replaced with its own, though any item's
   * `href` works. An omitted page is drawn nowhere, even where a group names
   * it, and loses its badge. Only the nav item goes: the page and its routes
   * still open, for whoever could open them before. Hrefs match exactly, so
   * an entry that names no item (a typo, a trailing slash, a page a later
   * release renamed) hides nothing.
   */
  omit?: readonly string[];
}

let appArrangement: NavArrangement | null = null;

/**
 * Set the app's arrangement of the admin sidebar. Call at module-import time
 * from `initAppNav()` in `lib/app/admin-nav.ts`. One arrangement: setting it
 * again replaces it (safe under HMR / repeated module imports).
 */
export function registerNavArrangement(arrangement: NavArrangement): void {
  appArrangement = arrangement;
}

/** The app's arrangement, or `null` when it set none: the sidebar as it was. */
export function getNavArrangement(): NavArrangement | null {
  return appArrangement;
}

/** Who is looking at the admin sidebar, as far as its way back depends on it. */
export interface NavViewer {
  /** A platform admin (the `'platform'` reach). */
  platform: boolean;
  /** The install runs `TENANCY_MODE=multi`. */
  multiTenant: boolean;
}

/**
 * The way back at the foot of the admin sidebar, for this viewer (#1455):
 * - a string names where it leads, the `{destination}` in "Back to {destination}";
 * - `null` keeps the platform's own name (the auth landing's label);
 * - `false` draws no way back at all, for a viewer whose home is inside the
 *   admin, in the expanded sidebar, the collapsed rail and the phone menu.
 * It never changes where the link goes. A string is drawn as given, so
 * return it in the viewer's language. Only the sidebar's foot reads this:
 * the Home crumb at the start of the admin header and the admin error page's
 * button still lead to the auth landing under its own name.
 */
export type NavBackLabel = (viewer: NavViewer) => string | null | false;

let appBackLabel: NavBackLabel | null = null;

/**
 * Set the app's way back. Call at module-import time from `initAppNav()` in
 * `lib/app/admin-nav.ts`. One label: setting it again replaces it.
 */
export function registerNavBackLabel(label: NavBackLabel): void {
  appBackLabel = label;
}

/** The app's way back, or `null` when it set none: the link as it was. */
export function getNavBackLabel(): NavBackLabel | null {
  return appBackLabel;
}

/** Test-only: clear the registry so each test starts from a known state. */
export function __resetNavRegistryForTests(): void {
  appSections.clear();
  appArrangement = null;
  appBackLabel = null;
}
