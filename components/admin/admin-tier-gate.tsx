'use client';

/**
 * Admin tier gate — the page-level tier check on in-app navigation (§111 t-810)
 *
 * The admin layout decides, on a full load, whether this viewer may open the
 * page: a platform admin any page, an org admin only one listed as org-tier,
 * by core or by the fork, and a holder of a fork's named tier only one
 * declared for a tier they hold (t-999), and on a page that requires an
 * entitlement switch, only where their org has it (§135 t-1034). Next.js does not re-render a layout on in-app
 * navigation, so without this an org admin following a link from an org-tier
 * page to a platform page would get that page's shell, with every API call
 * on it refused.
 *
 * So this re-derives the answer from the pathname on every navigation, against
 * the list the layout built and handed down (never one rebuilt here), the
 * way `<SurfaceSync>` re-derives the surface, and sends a viewer who may not
 * open the page to the landing route — rendering nothing meanwhile, not the
 * page. It is the reader's refusal, not the security boundary: the API routes
 * the page calls each ask the policy themselves.
 *
 * A page whose switch the app shows locked (`whenLacking: 'lock'`, t-1053),
 * and which the viewer's org lacks, renders why it is closed in its place
 * instead: the app's message and upgrade link, never the page.
 *
 * A platform viewer passes straight through, so the console of every platform
 * admin is what it was before this existed.
 */

import { useEffect } from 'react';
import { usePathname, useRouter } from 'next/navigation';

import { LockedAdminPage } from '@/components/admin/locked-admin-page';
import {
  adminPageRequirementOf,
  adminPageTierOf,
  EVERY_VIEWER_ADMIN_PAGES,
  lockedAdminPageOf,
  reachesAdminPage,
  type AdminPageRequirement,
  type AdminReach,
  type LockedAdminSwitch,
  type NamedTierAdminPage,
} from '@/lib/auth/admin-tier';
import { AUTH_LANDING_ROUTE } from '@/lib/auth-landing/route';

export interface AdminTierGateProps {
  /** What the layout worked out this viewer may open. */
  reach: AdminReach;
  /** Every org-tier page pattern, core's and the fork's, as the layout read them. */
  orgTierPages: readonly string[];
  /** The fork's pages declared for a named tier (t-999), as the layout read them. Empty unless it registered one. */
  namedTierPages?: readonly NamedTierAdminPage[];
  /** The switch each of the fork's pages requires (t-1034), as the layout read them. Empty unless one declared `requires`. */
  pageRequirements?: readonly AdminPageRequirement[];
  /** The switches the viewer's org lacks that the app shows locked (t-1053), as the layout read them. */
  lockedSwitches?: readonly LockedAdminSwitch[];
  /**
   * Every page open to every admin viewer, core's and the fork's, as the layout read them
   * (#1456). Left out, core's alone, as the sidebar: the browser runs no fork init, and the
   * server render must agree with it.
   */
  everyViewerPages?: readonly string[];
  children: React.ReactNode;
}

const NO_LOCKED_SWITCHES: readonly LockedAdminSwitch[] = Object.freeze([]);

export function AdminTierGate({
  reach,
  orgTierPages,
  namedTierPages = [],
  pageRequirements = [],
  lockedSwitches = NO_LOCKED_SWITCHES,
  everyViewerPages = EVERY_VIEWER_ADMIN_PAGES,
  children,
}: AdminTierGateProps) {
  const pathname = usePathname();
  const router = useRouter();
  const pageTier = adminPageTierOf(pathname, orgTierPages, namedTierPages);
  const pageRequires = adminPageRequirementOf(pathname, orgTierPages, pageRequirements);
  const allowed = reachesAdminPage(reach, pathname, pageTier, pageRequires, everyViewerPages);
  const locked = allowed
    ? null
    : lockedAdminPageOf(reach, pathname, pageTier, pageRequires, lockedSwitches);

  useEffect(() => {
    if (!allowed && !locked) router.replace(AUTH_LANDING_ROUTE);
  }, [allowed, locked, router]);

  if (allowed) return <>{children}</>;
  return locked ? <LockedAdminPage locked={locked} /> : null;
}
