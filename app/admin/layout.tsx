import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { getTranslations } from 'next-intl/server';
import { getServerSession } from '@/lib/auth/utils';
import { AdminSidebar } from '@/components/admin/admin-sidebar';
import { AdminHeader } from '@/components/admin/admin-header';
import { AdminBand, adminBandCarriesHeaderActions } from '@/components/brand/admin-band';
import { BreadcrumbProvider } from '@/components/admin/breadcrumb-context';
import { AdminMobileNavProvider } from '@/components/admin/admin-mobile-nav';
import { InFlightExecutionBanner } from '@/components/admin/orchestration/in-flight-execution-banner';
import { ConfigHealthGlobalBanner } from '@/components/admin/config-health-global-banner';
import { BRAND } from '@/lib/brand';
import { AUTH_LANDING_ROUTE } from '@/lib/auth-landing/route';
import {
  requestActingOrg,
  requestAdminReach,
  requestLockedSwitches,
  requestMemberPlatformAdmin,
  requestSupportSession,
} from '@/lib/auth/admin-page-viewer';
import { SupportBanner } from '@/components/admin/support-banner';
import { MemberPlatformAdminBanner } from '@/components/layouts/member-platform-admin-banner';
import { AppAdminBanners } from '@/components/admin/app-admin-banners';
import { loadAdminBanners } from '@/lib/admin-banners/load';
import { isWaitlistEnabled } from '@/lib/waitlist/config';
import { billingEnabled } from '@/lib/billing/config';
import { aiCharging } from '@/lib/billing/plans';
import { isMultiTenant } from '@/lib/tenancy/context';
import { logger } from '@/lib/logging';
import {
  ADMIN_PATHNAME_HEADER,
  adminPageRequirementOf,
  adminPageTierOf,
  lockedAdminPageOf,
  reachesAdminPage,
} from '@/lib/auth/admin-tier';
import {
  adminPageRequirements,
  everyViewerAdminPages,
  namedTierAdminPages,
  orgScopedAdminPages,
  orgTierAdminPages,
} from '@/lib/auth/org-tier-admin-pages';
import { AdminTierGate } from '@/components/admin/admin-tier-gate';
import { getSharedSettingsAccess } from '@/lib/tenancy/shared-settings-access';
import { SharedSettingsAccessProvider } from '@/components/admin/shared-settings-access';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('admin.shell');
  return {
    title: {
      template: `%s - ${t('admin')} - ${BRAND.name}`,
      default: t('metaTitle', { brand: BRAND.name }),
    },
    description: t('metaDescription', { brand: BRAND.name }),
  };
}

/**
 * Admin Layout (Phase 4.4)
 *
 * Layout for all admin routes.
 * Admits whoever the authorization policy says may use the page: a platform
 * admin anywhere, an org OWNER/ADMIN on an org-tier page (§111 t-810), and a
 * holder of a fork's named tier on a page declared for it (t-999).
 * Everyone else is redirected to the landing route; unauthenticated users to
 * login.
 */
export default async function AdminLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const session = await getServerSession();

  // Redirect to login if not authenticated
  if (!session) {
    redirect('/login');
  }

  // Shared settings are read-only outside the install org at `multi` (§107
  // t-753); every page below asks the provider rather than working it out.
  // Started now so its one membership read runs alongside the policy's
  // instead of after it. It never throws.
  const sharedSettingsRead = getSharedSettingsAccess(session);

  // Redirect to the landing route if the authorization policy says this
  // principal may not use this page. The third of the places Sunrise asks the
  // question — the guards cover the API, this covers the admin tree's own
  // shell. A cookie session is the only way to reach a layout, so the
  // credential is not in doubt here.
  //
  // Asked once for the platform tier and, for whoever that refuses, once per
  // tier (`requestAdminReach`): `'org'` (§111 t-810), and each named tier the
  // fork registered (t-999). An org OWNER/ADMIN may open a page listed in
  // `ORG_TIER_ADMIN_PAGES` or by the fork (t-817), less any core section the
  // fork closed (t-929); a holder of a named tier only a page declared for a
  // tier they hold. The page's tier is resolved from the proxy's header,
  // because a layout is not handed a pathname; no header is no page, and no
  // page is the platform's. The principal is the one the guards build, from
  // the same org entry (`sessionPrincipal`, via `requestPrincipal`), so a
  // policy that reads `viewer.orgRole` answers the layout as it answers the
  // routes for every admitted caller. One difference is deliberate: where a
  // guard refuses a session whose org entry is refused, this asks with no org
  // facts, so a platform admin still reaches the console to switch org — see
  // `lib/auth/session-principal.ts`. A page registered with `requires`
  // (§135 t-1034) opens only where the reach records the policy admitting
  // the viewer to that tier with that switch as `scope.requires`. One whose
  // switch the app shows locked (`whenLacking: 'lock'`, t-1053), and which the
  // viewer's org lacks, is not redirected: `AdminTierGate` renders why it is
  // closed in its place, never the page.
  //
  // This runs on a full load only — Next.js does not re-render a layout on
  // in-app navigation — so `AdminTierGate` below re-checks each navigation
  // for the reader, and every API route the page calls checks for itself.
  // The gate and the sidebar judge by the lists and the reach this read
  // built, handed down, so the browser never builds its own.
  const requestHeaders = await headers();
  const pathname = requestHeaders.get(ADMIN_PATHNAME_HEADER);
  const orgTierPages = orgTierAdminPages();
  const namedTierPages = namedTierAdminPages();
  const pageRequirements = adminPageRequirements();
  // Core's pages open to every admin viewer and the fork's (#1456),
  // handed to the gate and the sidebar like the rest.
  const everyViewerPages = everyViewerAdminPages();
  const reach = await requestAdminReach();
  const lockedSwitches = await requestLockedSwitches();
  const pageTier = adminPageTierOf(pathname, orgTierPages, namedTierPages);
  const pageRequires = adminPageRequirementOf(pathname, orgTierPages, pageRequirements);
  if (
    !reachesAdminPage(reach, pathname, pageTier, pageRequires, everyViewerPages) &&
    !lockedAdminPageOf(reach, pathname, pageTier, pageRequires, lockedSwitches)
  ) {
    redirect(AUTH_LANDING_ROUTE);
  }

  // At `multi` every org-tier page is one org's, so the header names it
  // (§111 t-813). At `single` there is only the install org, and the header is
  // as it was. Started alongside the shared-settings read.
  const multiTenant = isMultiTenant();
  // The name is a label, so a failed lookup leaves it out rather than taking
  // the console down with it.
  const actingOrgRead = multiTenant
    ? requestActingOrg().catch((error: unknown) => {
        logger.error('admin layout: could not read the acting org', error);
        return null;
      })
    : Promise.resolve(null);
  // A support session (§121 t-824) is named across the whole console, and
  // so is one whose grant has just ended — the next request is refused, and
  // this says why and offers the way back. Like the org name, a failed read
  // leaves the banner out rather than taking the console down.
  const supportRead = multiTenant
    ? requestSupportSession().catch((error: unknown) => {
        logger.error('admin layout: could not read the support session', error);
        return null;
      })
    : Promise.resolve(null);
  // A platform admin acting in a customer org as a member there (t-1032) is
  // presented as that role alone, so the platform pages are closed to them
  // here; the banner says so and offers the switch back.
  const memberAdminRead = multiTenant
    ? requestMemberPlatformAdmin().catch((error: unknown) => {
        logger.error('admin layout: could not read the member platform admin view', error);
        return null;
      })
    : Promise.resolve(null);
  // The app's own banners (lib/app/admin-banners.ts, #1360), run alongside the
  // reads above and only for a viewer the policy admitted. Each one that
  // throws is logged and left out, so none can take the console down.
  const appBannersRead = loadAdminBanners();
  const [sharedSettings, actingOrg, supportSession, memberAdmin, appBanners] = await Promise.all([
    sharedSettingsRead,
    actingOrgRead,
    supportRead,
    memberAdminRead,
    appBannersRead,
  ]);

  // Every org-tier page, closed sections included: a platform admin there is
  // still looking at the entered org's. The header and the fork's band are
  // handed the same list, so both can tell an org-tier page apart.
  const orgScopedPages = orgScopedAdminPages();

  // The fork's admin band (components/brand/admin-band.tsx) sits above the
  // sidebar and the page, and renders nothing by default. When it carries the
  // user actions and the org being acted in, the header leaves them out.
  return (
    <BreadcrumbProvider>
      {/* The sidebar's phone menu: the header opens it, the sidebar draws it (#1390). */}
      <AdminMobileNavProvider>
        <div className="bg-background flex h-screen flex-col overflow-hidden">
          <AdminBand orgName={actingOrg?.name} orgTierPages={orgScopedPages} />
          <div className="flex min-h-0 flex-1 overflow-hidden">
            <AdminSidebar
              reach={reach}
              multiTenant={multiTenant}
              orgTierPages={orgTierPages}
              namedTierPages={namedTierPages}
              pageRequirements={pageRequirements}
              lockedSwitches={lockedSwitches}
              everyViewerPages={everyViewerPages}
              waitlistEnabled={isWaitlistEnabled()}
              billingEnabled={billingEnabled()}
              aiChargingEnabled={aiCharging() !== null}
            />
            <div className="flex flex-1 flex-col overflow-hidden">
              {supportSession && <SupportBanner view={supportSession} />}
              {memberAdmin && <MemberPlatformAdminBanner view={memberAdmin} />}
              <AdminHeader
                orgName={actingOrg?.name}
                orgTierPages={orgScopedPages}
                // Exactly `true`: if a fork turned admin-band.tsx into a client
                // module, this import is a client reference, not a boolean, and
                // the header keeps its actions rather than losing them.
                actionsInBand={adminBandCarriesHeaderActions === true}
              />
              <AppAdminBanners banners={appBanners} />
              {/* Config health reads a platform-only route, so an org admin is not shown it. */}
              {reach === 'platform' && <ConfigHealthGlobalBanner />}
              <InFlightExecutionBanner />
              {/* Scroll padding: a field brought into view by focus clears the
              sticky Save bars forms pin to the top or bottom of this area.
              The canvas tint is a theme token, so cards stand out from it and
              a fork restyles it from its brand theme (#1444). */}
              <main className="bg-canvas flex-1 scroll-py-32 overflow-y-auto overscroll-contain">
                <div className="p-6">
                  <SharedSettingsAccessProvider
                    readOnly={sharedSettings.readOnly}
                    canSwitch={sharedSettings.canSwitch}
                    installOrgMember={sharedSettings.installOrgMember}
                    isInstallOrg={sharedSettings.isInstallOrg}
                  >
                    <AdminTierGate
                      reach={reach}
                      orgTierPages={orgTierPages}
                      namedTierPages={namedTierPages}
                      pageRequirements={pageRequirements}
                      lockedSwitches={lockedSwitches}
                      everyViewerPages={everyViewerPages}
                    >
                      {children}
                    </AdminTierGate>
                  </SharedSettingsAccessProvider>
                </div>
              </main>
            </div>
          </div>
        </div>
      </AdminMobileNavProvider>
    </BreadcrumbProvider>
  );
}
