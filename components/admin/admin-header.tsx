'use client';

/**
 * Admin Header Component (Phase 4.4)
 *
 * Header for admin pages with breadcrumb navigation and user info.
 *
 * Breadcrumb labels: a page names a record-id segment with `<BreadcrumbLabel>`
 * (`components/admin/breadcrumb-context.tsx`); a fork names its own segments
 * in `lib/app/admin-breadcrumbs.ts`. See that file for the resolution order.
 */

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ChevronRight, Home } from 'lucide-react';
import { HeaderActions } from '@/components/layouts/header-actions';
import { ActingOrgLabel } from '@/components/admin/acting-org-label';
import { AdminMobileNavButton } from '@/components/admin/admin-mobile-nav';
import { useBreadcrumbLabels } from '@/components/admin/breadcrumb-context';
import { appSegmentLabels } from '@/lib/app/admin-breadcrumbs';
import { authLandingLabel, AUTH_LANDING_ROUTE } from '@/lib/auth-landing/route';

interface AdminHeaderProps {
  title?: string;
  description?: string;
  /**
   * The org the admin is acting in, named at `multi` only (§111 t-813):
   * everything on an org-tier page is that org's. Shown on org-tier pages
   * only, because a platform page (Users, Organisations) is install-wide and
   * naming an org there would read as a filter it does not apply.
   */
  orgName?: string;
  /** Every org-tier page pattern, core's and the fork's, as the layout read them. */
  orgTierPages: readonly string[];
  /**
   * The fork's admin band shows the user actions and the org being acted in
   * (`adminBandCarriesHeaderActions` in `components/brand/admin-band.tsx`), so
   * the header leaves both out rather than showing them twice.
   */
  actionsInBand?: boolean;
}

/**
 * The segments of the org-settings pages and the console root, named from the
 * catalogue (§138 t-1074), by their key in `admin.nav` / `admin.shell`. Staff
 * and orchestration segments keep the English below (owner ruling, §138
 * planning).
 */
const catalogueSegments: Readonly<
  Record<
    string,
    | 'access'
    | 'billing'
    | 'domains'
    | 'members'
    | 'orgOptions'
    | 'providerKeys'
    | 'supportAccess'
    | 'waitlist'
  >
> = {
  access: 'access',
  billing: 'billing',
  domains: 'domains',
  members: 'members',
  'org-options': 'orgOptions',
  'provider-keys': 'providerKeys',
  'support-access': 'supportAccess',
  waitlist: 'waitlist',
};

// Sunrise's names for its own segments. A fork names its segments (or renames
// these) in `lib/app/admin-breadcrumbs.ts`; anything unnamed is title-cased.
const segmentLabels: Record<string, string> = {
  admin: 'Admin',
  overview: 'Overview',
  users: 'Users',
  logs: 'Logs',
  features: 'Feature Flags',
  members: 'Members',
  // Named as the sidebar names them, where title-casing would get them wrong.
  // `orgs` is named from the catalogue's English-only strings (#1450), below.
  'provider-keys': 'AI keys',
  'price-book': 'Price list',
  orchestration: 'AI Orchestration',
  mcp: 'MCP Server',
  dlq: 'Dead Letter Queue',
  // Orchestration's segments, as the sidebar names them (#1444). Their pages
  // draw no title of their own, so an unnamed one would read "Admin".
  agents: 'Agents',
  'agent-profiles': 'Agent Profiles',
  capabilities: 'Capabilities',
  providers: 'Providers',
  'provider-models': 'Provider Models',
  workflows: 'Workflows',
  knowledge: 'Knowledge Base',
  executions: 'Executions',
  live: 'Live Engine',
  conversations: 'Conversations',
  approvals: 'Approval Queue',
  triggers: 'Inbound Triggers',
  'event-subscriptions': 'Event Subscriptions',
  evaluations: 'Testing',
  datasets: 'Datasets',
  runs: 'Batch Runs',
  experiments: 'Experiments',
  analytics: 'Analytics',
  costs: 'Costs & Budget',
  'audit-log': 'Audit Log',
  audit: 'Audit Log',
  learn: 'Learning',
  patterns: 'Patterns',
  settings: 'Settings',
  tags: 'Tags',
  cleanup: 'Clean Up',
  keys: 'API Keys',
  prompts: 'Prompts',
  resources: 'Resources',
  tools: 'Exposed Tools',
  // Action segments. A page that knows what it makes or edits names it more
  // closely with `<BreadcrumbLabel segment="new" label="New agent" />`.
  new: 'New',
  edit: 'Edit',
  compare: 'Compare',
  invite: 'Invite',
};

/**
 * Every Sunrise admin segment with a name of its own, for the test that walks
 * `app/admin` and fails on a segment the strip cannot name.
 */
export const SUNRISE_SEGMENT_LABELS: Readonly<Record<string, string>> = segmentLabels;
/**
 * Sunrise admin folders with pages under them but no page of their own, under
 * `app/admin`. The strip shows such a segment as text, not a link, since the
 * link would 404. A `[param]` segment stands for any segment but the static
 * folders beside it (`except`). The test that walks `app/admin` fails when
 * this list and the folders disagree.
 */
export const PAGELESS_ROUTES: ReadonlyArray<{ path: string; except?: readonly string[] }> = [
  { path: 'orchestration/experiments/[id]' },
  { path: 'orchestration/knowledge/[id]', except: ['tags'] },
  { path: 'orchestration/learn/patterns' },
];

/** Whether the crumb for these segments (after `admin`) names a folder with no page. */
function hasNoPage(segments: readonly string[]): boolean {
  return PAGELESS_ROUTES.some(({ path, except = [] }) => {
    const parts = path.split('/');
    return (
      parts.length === segments.length &&
      parts.every((part, i) =>
        part.startsWith('[') ? !except.includes(segments[i]) : part === segments[i]
      )
    );
  });
}

/** Segments the catalogue names, in the viewer's language. */
export const CATALOGUE_SEGMENTS: readonly string[] = [
  'admin',
  'orgs',
  'subdomains',
  ...Object.keys(catalogueSegments),
];

/**
 * The map's own entry for a segment. Own keys only: the segment comes from the
 * URL, and `/admin/constructor` must not read `Object.prototype.constructor`.
 */
function ownLabel(map: Readonly<Record<string, string>>, segment: string): string | undefined {
  return Object.hasOwn(map, segment) ? map[segment] : undefined;
}

/**
 * `some-new-section` → `Some New Section`. The last resort for an unnamed
 * segment. A segment with a digit in it is left as typed: it is almost always
 * a record id (a cuid always has one), and `Cmwf0pagx…` reads worse than the
 * id itself. A page names its id with `<BreadcrumbLabel>` instead.
 */
function humanizeSegment(segment: string): string {
  if (/\d/.test(segment)) return segment;
  return segment
    .split('-')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

export function AdminHeader({
  title,
  description,
  orgName,
  orgTierPages,
  actionsInBand = false,
}: AdminHeaderProps) {
  const t = useTranslations('admin.shell');
  const tNav = useTranslations('admin.nav');
  const tEnglish = useTranslations('englishOnly.shell.breadcrumbs');
  const tLayout = useTranslations('layout.nav');
  const pathname = usePathname();
  // Pages register readable names for their dynamic id segments here.
  const labelOverrides = useBreadcrumbLabels();

  /**
   * Core's name for a segment the catalogue names, in the viewer's language;
   * `orgs` in English-only words, which an app can reword but which are never
   * translated (#1450).
   */
  const catalogueLabel = (segment: string): string | undefined => {
    if (segment === 'admin') return t('admin');
    if (segment === 'orgs' || segment === 'subdomains') return tEnglish(segment);
    return Object.hasOwn(catalogueSegments, segment) ? tNav(catalogueSegments[segment]) : undefined;
  };

  /** A known name for the segment: registered by the page, the fork's, or core's. */
  const knownLabel = (segment: string): string | undefined =>
    ownLabel(labelOverrides, segment) ??
    ownLabel(appSegmentLabels, segment) ??
    catalogueLabel(segment) ??
    ownLabel(segmentLabels, segment);

  // Generate breadcrumbs from pathname
  const segments = pathname.split('/').filter(Boolean);
  const breadcrumbs = segments.map((segment, index) => {
    const href = '/' + segments.slice(0, index + 1).join('/');
    const label = knownLabel(segment) ?? humanizeSegment(segment);
    const isLast = index === segments.length - 1;
    const linked = !isLast && !(segments[0] === 'admin' && hasNoPage(segments.slice(1, index + 1)));

    return { href, label, linked };
  });

  // Use the last segment as the title if not provided. Only a known label: a
  // title-cased record id is worse than a generic heading.
  const lastSegment = segments[segments.length - 1] ?? '';
  const pageTitle = title || knownLabel(lastSegment) || t('admin');

  return (
    <header className="bg-background border-b">
      <div className="flex items-center justify-between gap-3 px-4 py-4 md:px-6">
        {/* Below `md`, the button that opens the sidebar as a menu (#1390). */}
        <AdminMobileNavButton />
        <div className="min-w-0 flex-1 space-y-1">
          {/* Breadcrumbs */}
          <nav className="text-muted-foreground flex flex-wrap items-center gap-1 text-sm">
            <Link
              href={AUTH_LANDING_ROUTE}
              className="hover:text-foreground transition-colors"
              aria-label={authLandingLabel(tLayout('dashboard'))}
            >
              <Home className="h-4 w-4" />
            </Link>
            {breadcrumbs.map((crumb) => (
              <span key={crumb.href} className="flex items-center gap-1">
                <ChevronRight className="h-4 w-4" />
                {crumb.linked ? (
                  <Link href={crumb.href} className="hover:text-foreground transition-colors">
                    {crumb.label}
                  </Link>
                ) : (
                  <span
                    className={
                      crumb === breadcrumbs.at(-1) ? 'text-foreground font-medium' : undefined
                    }
                  >
                    {crumb.label}
                  </span>
                )}
              </span>
            ))}
          </nav>

          {/* Page title */}
          <h1 className="text-2xl font-bold tracking-tight">{pageTitle}</h1>
          {description && <p className="text-muted-foreground text-sm">{description}</p>}
        </div>

        {/* Right cluster: an empty slot a page can portal into by its id
            (`#admin-header-slot`, e.g. a section's brand mark or actions), the
            org being acted in at `multi`, then the shared user actions. The
            last two move to the fork's admin band when it carries them. */}
        <div className="flex items-center gap-3">
          <div id="admin-header-slot" className="flex items-center" />
          {!actionsInBand && <ActingOrgLabel orgName={orgName} orgTierPages={orgTierPages} />}
          {!actionsInBand && <HeaderActions />}
        </div>
      </div>
    </header>
  );
}
