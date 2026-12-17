'use client';

/**
 * Admin Sidebar Component (Phase 4.4)
 *
 * Sidebar navigation for the admin dashboard.
 * Highlights the current page and provides quick access to all admin sections.
 */

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';
import {
  LayoutDashboard,
  Building2,
  Users,
  FileText,
  ToggleRight,
  ChevronLeft,
  ChevronRight,
  Bot,
  Wrench,
  Server,
  GitBranch,
  BookOpen,
  DollarSign,
  GraduationCap,
  ClipboardCheck,
  Plug,
  BarChart3,
  Webhook,
  Settings,
  Hammer,
  Activity,
  ClipboardList,
  ShieldCheck,
  PlayCircle,
  MessagesSquare,
  UserCog,
  UsersRound,
  KeySquare,
  LifeBuoy,
  CreditCard,
  Receipt,
  Hourglass,
  Lock,
  SlidersHorizontal,
  UserCheck,
  Globe,
  Search,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { UpgradeLink } from '@/components/admin/locked-admin-page';
import { API } from '@/lib/api/endpoints';
import { executionCountsResponseSchema } from '@/lib/validations/orchestration';
import { parsePaginationMeta } from '@/lib/validations/common';
import {
  getNavArrangement,
  getNavBackLabel,
  getRegisteredNavSections,
  type NavArrangement,
  type NavItem,
  type NavSection,
  type NavSubgroup,
} from '@/lib/admin-nav/registry';
import { initAppNav } from '@/lib/app/admin-nav';
import { useLocalStorage } from '@/lib/hooks/use-local-storage';
import { ADMIN_SIDEBAR_ID, useAdminMobileNav } from '@/components/admin/admin-mobile-nav';
import {
  ACCESS_EXPLAINER_PAGE,
  adminPageRequirementOf,
  adminPageTierOf,
  EVERY_VIEWER_ADMIN_PAGES,
  isEveryViewerAdminPage,
  lockedSwitchFor,
  reachesTier,
  type AdminPageRequirement,
  type AdminReach,
  type LockedAdminSwitch,
  type NamedTierAdminPage,
} from '@/lib/auth/admin-tier';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { authLandingLabel, AUTH_LANDING_ROUTE } from '@/lib/auth-landing/route';

// Auto-wire the app's admin-nav registrations (fork-readiness — the `lib/app/`
// bootstrap surface). Runs once when this client module loads (and during the
// component's server render), so a fork's `registerNavSection()` calls in
// `lib/app/admin-nav.ts` populate the registry before `getRegisteredNavSections()`
// is read below. Module-level registries don't cross Next.js's
// middleware/server/client bundle boundaries, so the client-side nav registry
// is wired here rather than in a shared server bootstrap. Idempotent by title.
initAppNav();

/** Exported for the admin-tier roster test, which holds each core item's `tier` to the page roster. */
export const coreNavSections: NavSection[] = [
  {
    title: 'Overview',
    items: [
      {
        href: '/admin/overview',
        label: 'Dashboard',
        icon: LayoutDashboard,
        description: 'System status and stats',
      },
    ],
  },
  {
    title: 'Management',
    items: [
      {
        href: '/admin/users',
        label: 'Users',
        icon: Users,
        description: 'Manage user accounts',
      },
      {
        href: '/admin/members',
        tier: 'org',
        label: 'Members',
        icon: UsersRound,
        description: 'People in this organisation',
      },
      {
        href: '/admin/org-options',
        tier: 'org',
        label: 'Options',
        icon: SlidersHorizontal,
        description: 'Language, and parts of the app this organisation turns on or off',
      },
      {
        href: '/admin/provider-keys',
        tier: 'org',
        label: 'AI keys',
        icon: KeySquare,
        description: 'Run this organisation on its own AI provider accounts',
      },
      {
        href: '/admin/support-access',
        tier: 'org',
        label: 'Support access',
        icon: LifeBuoy,
        description: 'Let platform support into this organisation',
      },
      {
        href: '/admin/domains',
        tier: 'org',
        label: 'Domains',
        icon: Globe,
        description: 'The web addresses this organisation opens on',
      },
      {
        href: '/admin/billing',
        tier: 'org',
        label: 'Billing',
        icon: CreditCard,
        description: 'Your plan, what you have used, and paying for it',
      },
      {
        href: '/admin/waitlist',
        tier: 'org',
        label: 'Waitlist',
        icon: Hourglass,
        description: 'People waiting to be let in',
      },
      {
        href: '/admin/orgs',
        label: 'Organisations',
        icon: Building2,
        description: 'Organisations and their approved providers',
      },
      // Platform staff only (no tier). Shown only when the app charges for AI
      // use (`aiCharging()`), as its routes answer `ai_charging_off` otherwise
      // (§144 t-1223).
      {
        href: '/admin/billing/price-book',
        label: 'Price list',
        icon: Receipt,
        description: 'Prices for AI use, published as versions',
      },
      {
        href: '/admin/subdomains',
        label: 'Subdomains',
        icon: Globe,
        description: 'Names awaiting review, and blocked names',
      },
      {
        href: '/admin/features',
        label: 'Feature Flags',
        icon: ToggleRight,
        description: 'Toggle features',
      },
      // No tier: its page opens to every viewer the console admits
      // (EVERY_VIEWER_ADMIN_PAGES, t-1091), and the sidebar shows it to each.
      {
        href: ACCESS_EXPLAINER_PAGE,
        label: 'Roles and access',
        icon: UserCheck,
        description: 'The roles, and what each one can do',
      },
    ],
  },
  {
    title: 'AI Orchestration',
    subgroups: [
      {
        label: '',
        items: [
          {
            href: '/admin/orchestration',
            tier: 'org',
            label: 'Dashboard',
            icon: Bot,
            description: 'Overview and setup',
            exact: true,
          },
        ],
      },
      {
        label: 'Build',
        icon: Hammer,
        items: [
          {
            href: '/admin/orchestration/agents',
            tier: 'org',
            label: 'Agents',
            icon: Users,
            description: 'Manage AI agents',
          },
          {
            href: '/admin/orchestration/agent-profiles',
            label: 'Agent Profiles',
            icon: UserCog,
            description: 'Shared persona / voice / guardrails',
          },
          {
            href: '/admin/orchestration/capabilities',
            label: 'Capabilities',
            icon: Wrench,
            description: 'Tool definitions',
          },
          {
            href: '/admin/orchestration/providers',
            label: 'Providers',
            icon: Server,
            description: 'LLM providers',
          },
          {
            href: '/admin/orchestration/workflows',
            tier: 'org',
            label: 'Workflows',
            icon: GitBranch,
            description: 'Multi-step flows',
          },
          {
            href: '/admin/orchestration/mcp',
            tier: 'org',
            label: 'MCP Server',
            icon: Plug,
            description: 'External tool access',
          },
        ],
      },
      {
        label: 'Operate',
        icon: Activity,
        items: [
          {
            href: '/admin/orchestration/knowledge',
            tier: 'org',
            label: 'Knowledge Base',
            icon: BookOpen,
            description: 'Docs and patterns',
          },
          {
            href: '/admin/orchestration/executions',
            tier: 'org',
            label: 'Executions',
            icon: PlayCircle,
            description: 'Live engine state and runtime history',
          },
          {
            href: '/admin/orchestration/conversations',
            tier: 'org',
            label: 'Conversations',
            icon: MessagesSquare,
            description: 'Chat history + audit',
          },
          {
            href: '/admin/orchestration/approvals',
            tier: 'org',
            label: 'Approval Queue',
            icon: ShieldCheck,
            description: 'Pending approvals',
          },
          {
            href: '/admin/orchestration/triggers',
            tier: 'org',
            label: 'Inbound Triggers',
            icon: Webhook,
            description: 'Webhook URLs that fire workflows',
          },
          {
            href: '/admin/orchestration/event-subscriptions',
            tier: 'org',
            label: 'Event Subscriptions',
            icon: Webhook,
            description: 'Outbound webhook notifications',
          },
          {
            href: '/admin/orchestration/evaluations',
            tier: 'org',
            label: 'Testing',
            icon: ClipboardCheck,
            description: 'Evaluations & experiments',
          },
          {
            href: '/admin/orchestration/analytics',
            tier: 'org',
            label: 'Analytics',
            icon: BarChart3,
            description: 'Usage and insights',
          },
          {
            href: '/admin/orchestration/costs',
            tier: 'org',
            label: 'Costs & Budget',
            icon: DollarSign,
            description: 'Spend and alerts',
          },
          {
            href: '/admin/orchestration/audit-log',
            label: 'Audit Log',
            icon: ClipboardList,
            description: 'Admin action history',
          },
        ],
      },
      {
        label: '',
        items: [
          {
            href: '/admin/orchestration/learn',
            label: 'Learning',
            icon: GraduationCap,
            description: 'Pattern explorer',
          },
          {
            href: '/admin/orchestration/settings',
            label: 'Settings',
            icon: Settings,
            description: 'Global defaults',
          },
        ],
      },
    ],
  },
  {
    title: 'System',
    items: [
      {
        href: '/admin/logs',
        label: 'Logs',
        icon: FileText,
        description: 'View application logs',
      },
    ],
  },
];

function isItemActive(item: NavItem, pathname: string): boolean {
  return item.exact
    ? pathname === item.href
    : pathname === item.href || pathname.startsWith(`${item.href}/`);
}

/**
 * The items shown locked for this viewer (§135 t-1053), by href: kept in the
 * nav, but rendered as a lock with the app's message rather than a link.
 * Empty unless the app registered a switch `whenLacking: 'lock'` that the
 * viewer's org lacks.
 */
const LockedItemsContext = createContext<ReadonlyMap<string, LockedAdminSwitch>>(new Map());

/**
 * An item the viewer's org lacks the switch for, shown locked: its icon and
 * label with a lock, opening the app's message and upgrade link rather than
 * the page. Any other item renders as `children`, the link.
 */
function LockedOr({
  item,
  collapsed,
  nested,
  children,
}: {
  item: NavItem;
  collapsed: boolean;
  nested?: boolean;
  children: React.ReactNode;
}) {
  const t = useTranslations('admin.shell');
  const locked = useContext(LockedItemsContext).get(item.href);
  if (!locked) return <>{children}</>;
  const Icon = item.icon;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            'text-muted-foreground/70 hover:bg-accent flex w-full items-center rounded-md text-left transition-colors',
            nested ? 'gap-2.5 px-2 py-1.5 text-[13px]' : 'gap-3 px-2 py-2 text-sm font-medium',
            collapsed && 'justify-center'
          )}
          title={collapsed ? t('lockedItem', { label: item.label }) : undefined}
          aria-label={t('lockedItem', { label: item.label })}
        >
          <Icon className={cn('shrink-0', nested ? 'h-4 w-4' : 'h-5 w-5')} />
          {!collapsed && <span className="flex-1">{item.label}</span>}
          {!collapsed && <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
        </button>
      </PopoverTrigger>
      <PopoverContent side="right" align="start" className="space-y-3 text-sm">
        <p className="font-medium">{t('notAvailable', { label: locked.label })}</p>
        <p className="text-muted-foreground">{locked.message}</p>
        <UpgradeLink locked={locked} size="sm" />
      </PopoverContent>
    </Popover>
  );
}

function NavItemList({
  items,
  pathname,
  collapsed,
  nested,
}: {
  items: NavItem[];
  pathname: string;
  collapsed: boolean;
  nested?: boolean;
}) {
  return (
    <ul
      className={cn('space-y-0.5', nested && !collapsed && 'border-border/40 ml-3 border-l pl-1')}
    >
      {items.map((item) => {
        const active = isItemActive(item, pathname);
        const Icon = item.icon;

        return (
          <li key={item.href}>
            <LockedOr item={item} collapsed={collapsed} nested={nested}>
              <Link
                href={item.href}
                className={cn(
                  'flex items-center rounded-md transition-colors',
                  nested
                    ? 'gap-2.5 px-2 py-1.5 text-[13px]'
                    : 'gap-3 px-2 py-2 text-sm font-medium',
                  active
                    ? nested
                      ? 'bg-primary/10 text-primary font-medium'
                      : 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground',
                  collapsed && 'justify-center'
                )}
                title={collapsed ? item.label : undefined}
                aria-current={active ? 'page' : undefined}
              >
                <Icon className={cn('shrink-0', nested ? 'h-4 w-4' : 'h-5 w-5')} />
                {!collapsed && <span className="flex-1">{item.label}</span>}
                {!collapsed && item.badge != null && item.badge > 0 && (
                  <span className="bg-tone-warning-foreground text-tone-warning ml-auto rounded-full px-1.5 py-0.5 text-[10px] leading-none font-medium">
                    {item.badge}
                  </span>
                )}
              </Link>
            </LockedOr>
          </li>
        );
      })}
    </ul>
  );
}

function CollapsibleSubgroup({
  group,
  pathname,
  collapsed: sidebarCollapsed,
  storedOpen,
  onToggle,
  forceOpen = false,
}: {
  group: NavSubgroup;
  pathname: string;
  collapsed: boolean;
  /** What this person last chose for the group, if anything (#1390). */
  storedOpen?: boolean;
  /** Records the choice, so the group opens the same way on the next load. */
  onToggle: (label: string, open: boolean) => void;
  /** Open regardless, while a filter is narrowing the items. */
  forceOpen?: boolean;
}) {
  const hasActiveChild = useMemo(
    () => group.items.some((item) => isItemActive(item, pathname)),
    [group.items, pathname]
  );

  const hasBadge = useMemo(
    () => group.items.some((item) => item.badge != null && item.badge > 0),
    [group.items]
  );

  // What the person last chose, remembered across loads; with no choice
  // stored, open on an active child, as before (#1390).
  const manualOpen = storedOpen ?? hasActiveChild;

  // Open if user toggled it open, has an active child, or has a badge
  const open = manualOpen || hasBadge || forceOpen;

  const toggle = useCallback(
    () => onToggle(group.label, !manualOpen),
    [onToggle, group.label, manualOpen]
  );

  const GroupIcon = group.icon;

  // When sidebar is collapsed, show group icon as a toggle
  if (sidebarCollapsed) {
    return (
      <div className="mt-1">
        {GroupIcon && (
          <button
            type="button"
            onClick={toggle}
            className={cn(
              'mx-auto flex h-9 w-9 items-center justify-center rounded-md transition-colors',
              hasActiveChild
                ? 'text-foreground'
                : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground'
            )}
            title={group.label}
            aria-label={group.label}
            aria-expanded={open}
          >
            <GroupIcon className="h-5 w-5" />
          </button>
        )}
        {open && <NavItemList items={group.items} pathname={pathname} collapsed nested />}
      </div>
    );
  }

  return (
    <li className="mt-1">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className={cn(
          'flex w-full items-center gap-3 rounded-md px-2 py-2 text-sm font-medium transition-colors',
          hasActiveChild
            ? 'text-foreground'
            : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground'
        )}
      >
        {GroupIcon && <GroupIcon className="h-5 w-5 shrink-0" />}
        <span className="flex-1 text-left">{group.label}</span>
        <ChevronRight
          className={cn(
            'h-3.5 w-3.5 shrink-0 opacity-40 transition-transform duration-200',
            open && 'rotate-90'
          )}
        />
      </button>
      <div
        className={cn(
          'grid transition-[grid-template-rows] duration-200',
          open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
        )}
      >
        <div className="overflow-hidden">
          <div className="mt-0.5">
            <NavItemList items={group.items} pathname={pathname} collapsed={false} nested />
          </div>
        </div>
      </div>
    </li>
  );
}

/**
 * A section as the sidebar draws it. `untitled` marks the arrangement's
 * pinned pages (#1454), drawn with no heading; its `title` is only the React
 * key, never shown.
 */
export interface ShownNavSection extends NavSection {
  untitled?: true;
}

/** The key of the pinned pages' section. No core or app section is titled so. */
export const PINNED_NAV_SECTION_KEY = 'sunrise:pinned';

/**
 * Applies the app's arrangement (#1391) to the sections a viewer is shown,
 * after every rule that decides what they may see. Its pinned pages come
 * first, in one section with no heading (#1454); then the arranged groups,
 * holding the pages they name that are still shown; a staff group is left
 * out unless the viewer is a platform viewer, and a group or subgroup left
 * empty is dropped. A page it omits is drawn nowhere. Every other shown page
 * it does not place stays in its own section after them, so nothing is lost
 * by accident. With no arrangement the sections are returned unchanged.
 */
export function arrangeNavSections(
  sections: NavSection[],
  arrangement: NavArrangement | null,
  reach: AdminReach
): ShownNavSection[] {
  if (!arrangement) return sections;

  const shown = new Map<string, NavItem>();
  for (const section of sections) {
    for (const item of [
      ...(section.items ?? []),
      ...(section.subgroups ?? []).flatMap((group) => group.items),
    ]) {
      if (!shown.has(item.href)) shown.set(item.href, item);
    }
  }

  // An omitted page counts as placed, so no group draws it and it is not left
  // in the trailing sections (#1420).
  const placed = new Set<string>(arrangement.omit ?? []);
  const take = (hrefs: readonly string[] = []): NavItem[] =>
    hrefs.flatMap((href) => {
      const item = shown.get(href);
      if (!item || placed.has(href)) return [];
      placed.add(href);
      return [item];
    });

  const arranged: ShownNavSection[] = [];
  // Taken before any group, so a page both pinned and grouped is pinned.
  const pinned = take(arrangement.pinned);
  if (pinned.length > 0) {
    arranged.push({ title: PINNED_NAV_SECTION_KEY, untitled: true, items: pinned });
  }
  for (const group of arrangement.groups) {
    if (group.audience === 'staff' && reach !== 'platform') continue;
    const items = take(group.hrefs);
    const subgroups: NavSubgroup[] = (group.subgroups ?? []).flatMap((sub) => {
      const subItems = take(sub.hrefs);
      return subItems.length > 0 ? [{ label: sub.label, icon: sub.icon, items: subItems }] : [];
    });
    if (items.length === 0 && subgroups.length === 0) continue;
    arranged.push({
      title: group.title,
      ...(group.titleNode !== undefined ? { titleNode: group.titleNode } : {}),
      ...(items.length > 0 ? { items } : {}),
      ...(subgroups.length > 0 ? { subgroups } : {}),
    });
  }

  const rest = (items: NavItem[]) => items.filter((item) => !placed.has(item.href));
  const remaining = sections.flatMap((section) => {
    const items = section.items ? rest(section.items) : undefined;
    const subgroups = section.subgroups
      ?.map((group) => ({ ...group, items: rest(group.items) }))
      .filter((group) => group.items.length > 0);
    if (!items?.length && !subgroups?.length) return [];
    return [
      {
        ...section,
        items: items?.length ? items : undefined,
        subgroups: subgroups?.length ? subgroups : undefined,
      },
    ];
  });

  // A group titled like a section that still has pages takes them after its
  // own, so a title is drawn once (it is the React key).
  const mergedTitles = new Set<string>();
  const merged = arranged.map((group) => {
    if (group.untitled) return group;
    const same = remaining.find((section) => section.title === group.title);
    if (!same) return group;
    mergedTitles.add(same.title);
    const items = [...(group.items ?? []), ...(same.items ?? [])];
    const subgroups = [...(group.subgroups ?? []), ...(same.subgroups ?? [])];
    return {
      ...group,
      items: items.length > 0 ? items : undefined,
      subgroups: subgroups.length > 0 ? subgroups : undefined,
    };
  });

  return [...merged, ...remaining.filter((section) => !mergedTitles.has(section.title))];
}

/**
 * The "Go to" filter (#1390): the items whose label or description holds every
 * word of the query, ignoring case. A subgroup keeps its matching items and a
 * section its matching items and subgroups; anything left empty is dropped.
 * A blank query returns the sections unchanged.
 */
export function filterNavSections<S extends NavSection>(sections: S[], query: string): S[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return sections;
  const matches = (item: NavItem) => {
    const text = `${item.label} ${item.description}`.toLowerCase();
    return words.every((word) => text.includes(word));
  };
  return sections.flatMap((section) => {
    const items = section.items?.filter(matches);
    const subgroups = section.subgroups
      ?.map((group) => ({ ...group, items: group.items.filter(matches) }))
      .filter((group) => group.items.length > 0);
    if (!items?.length && !subgroups?.length) return [];
    return [
      {
        ...section,
        items: items?.length ? items : undefined,
        subgroups: subgroups?.length ? subgroups : undefined,
      },
    ];
  });
}

/** Every item the sections show, in the order drawn. */
function itemsOf(sections: NavSection[]): NavItem[] {
  return sections.flatMap((section) => [
    ...(section.items ?? []),
    ...(section.subgroups ?? []).flatMap((group) => group.items),
  ]);
}

/** Where the sidebar's preferences are kept in the browser (#1390). */
const COLLAPSED_KEY = 'sunrise.admin-sidebar.collapsed';
const OPEN_GROUPS_KEY = 'sunrise.admin-sidebar.open-groups';

/** The stored open-group choices, keeping only well-formed entries. */
function openGroupsFrom(stored: unknown): Record<string, boolean> {
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return {};
  const out: Record<string, boolean> = {};
  for (const [label, open] of Object.entries(stored)) {
    if (typeof open === 'boolean') out[label] = open;
  }
  return out;
}

/** At or above the `md` breakpoint, where the sidebar sits beside the page. */
function isWideScreen(): boolean {
  if (typeof window.matchMedia !== 'function') return true;
  return window.matchMedia('(min-width: 768px)').matches;
}

/** True when a key press lands in something the person is typing into. */
function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT'
  );
}

interface AdminSidebarProps {
  className?: string;
  /**
   * What the layout worked out this viewer may open (§111 t-810, t-999). A
   * platform viewer sees every item; anyone else only the items marked with a
   * tier they hold — `'org'` for an org admin, a fork's named tier for its
   * holders. Required, so no render site can forget it and show an org admin
   * the platform's nav.
   */
  reach: AdminReach;
  /**
   * Every page an org admin may open, as the layout read it (t-929). A viewer
   * sees an item only when its page is on this list and in a tier they hold,
   * so a core section the fork closed drops out of the nav with its pages.
   * Unread for a platform viewer.
   */
  orgTierPages: readonly string[];
  /**
   * The fork's pages declared for a named tier (t-999), as the layout read
   * them, so the sidebar can tell which tier an item's page is in. Empty
   * unless the fork registered one.
   */
  namedTierPages?: readonly NamedTierAdminPage[];
  /**
   * The switch each of the fork's pages requires (§135 t-1034), as the layout
   * read them. An item is hidden when its page, or the item itself, requires
   * a switch the viewer's org lacks. Empty unless a page declared `requires`.
   */
  pageRequirements?: readonly AdminPageRequirement[];
  /**
   * The switches the viewer's org lacks that the app shows locked rather than
   * hidden (§135 t-1053), as the layout read them. An item closed only by one
   * of these is shown with a lock and the app's message instead of hidden.
   */
  lockedSwitches?: readonly LockedAdminSwitch[];
  /**
   * Every page open to every admin viewer, core's and the fork's, as the
   * layout read them (#1456). Left out, core's alone: the browser runs
   * no fork init.
   */
  everyViewerPages?: readonly string[];
  /**
   * The install runs `TENANCY_MODE=multi`. Items that only mean something
   * with more than one org (`MULTI_TENANT_ONLY`) are hidden otherwise, so the
   * console at `single` is what it was before them.
   */
  multiTenant?: boolean;
  /**
   * The app has a waitlist (`lib/app/waitlist-config.ts` filled in, §125).
   * Its item is hidden otherwise, as its routes answer 404.
   */
  waitlistEnabled?: boolean;
  /**
   * Billing is on (`billingEnabled()`, §139 t-1095). Its item is hidden
   * otherwise, as its page does not exist and its routes answer `billing_off`.
   */
  billingEnabled?: boolean;
  /**
   * The app charges for AI use (`aiCharging()`, §144 t-1223). The price list
   * item is hidden otherwise, as its routes answer `ai_charging_off`.
   */
  aiChargingEnabled?: boolean;
}

/**
 * Items shown at `multi` only. Members (§111 t-813) manages one org's roster,
 * and at `single` the only org is the install org, whose roles follow the
 * platform role and are managed on Users. Support access (§121 t-823) is
 * one org consenting to the vendor, and at `single` there is no other org.
 * AI keys (§137 t-1045) are an org's own vendor accounts, and at `single` the
 * one org's keys are the install's. Subdomains (§140 t-1137), the org's
 * Domains and the staff's review of them, name one org among several.
 */
const MULTI_TENANT_ONLY: ReadonlySet<string> = new Set([
  '/admin/members',
  '/admin/provider-keys',
  '/admin/support-access',
  '/admin/domains',
  '/admin/subdomains',
]);

/** The sections without the `multi`-only items, when the install is not `multi`. */
export function sectionsForMode(sections: NavSection[], multiTenant: boolean): NavSection[] {
  if (multiTenant) return sections;
  const kept = (items: NavItem[]) => items.filter((item) => !MULTI_TENANT_ONLY.has(item.href));
  return sections.map((section) => ({
    ...section,
    ...(section.items ? { items: kept(section.items) } : {}),
    ...(section.subgroups
      ? { subgroups: section.subgroups.map((group) => ({ ...group, items: kept(group.items) })) }
      : {}),
  }));
}

/**
 * Items shown only when the app has switched their capability on. Options
 * (t-1054) is not among them: it carries the org's language (§138 t-1074),
 * which every install has, whether or not the app registers an org-set switch.
 */
const WAITLIST_ITEM = '/admin/waitlist';
const BILLING_ITEM = '/admin/billing';
const PRICE_LIST_ITEM = '/admin/billing/price-book';

/**
 * The sections without the waitlist item when the app has no waitlist,
 * without the billing item when billing is off, and without the price list
 * item when the app does not charge for AI use.
 */
export function sectionsForCapabilities(
  sections: NavSection[],
  {
    waitlistEnabled,
    billingEnabled = false,
    aiChargingEnabled = false,
  }: { waitlistEnabled: boolean; billingEnabled?: boolean; aiChargingEnabled?: boolean }
): NavSection[] {
  if (waitlistEnabled && billingEnabled && aiChargingEnabled) return sections;
  const off = new Set<string>();
  if (!waitlistEnabled) off.add(WAITLIST_ITEM);
  if (!billingEnabled) off.add(BILLING_ITEM);
  if (!aiChargingEnabled) off.add(PRICE_LIST_ITEM);
  const kept = (items: NavItem[]) => items.filter((item) => !off.has(item.href));
  return sections.map((section) => ({
    ...section,
    ...(section.items ? { items: kept(section.items) } : {}),
    ...(section.subgroups
      ? { subgroups: section.subgroups.map((group) => ({ ...group, items: kept(group.items) })) }
      : {}),
  }));
}

/**
 * The core items an org admin opens for the org-settings pages, and the
 * section that holds them, read from the catalogue (§138 t-1074) by href and
 * by title. Everything else keeps the English in {@link coreNavSections}:
 * staff-only items and the orchestration items stay English (owner ruling,
 * §138 planning), and a fork's own items are the fork's copy, used as given.
 */
type NavKey =
  | 'access'
  | 'accessDescription'
  | 'billing'
  | 'billingDescription'
  | 'domains'
  | 'domainsDescription'
  | 'management'
  | 'members'
  | 'membersDescription'
  | 'orgOptions'
  | 'orgOptionsDescription'
  | 'providerKeys'
  | 'providerKeysDescription'
  | 'supportAccess'
  | 'supportAccessDescription'
  | 'waitlist'
  | 'waitlistDescription';

const CATALOGUE_ITEMS: Readonly<Record<string, { label: NavKey; description: NavKey }>> = {
  [ACCESS_EXPLAINER_PAGE]: { label: 'access', description: 'accessDescription' },
  '/admin/members': { label: 'members', description: 'membersDescription' },
  '/admin/org-options': { label: 'orgOptions', description: 'orgOptionsDescription' },
  '/admin/provider-keys': { label: 'providerKeys', description: 'providerKeysDescription' },
  '/admin/support-access': { label: 'supportAccess', description: 'supportAccessDescription' },
  '/admin/domains': { label: 'domains', description: 'domainsDescription' },
  '/admin/billing': { label: 'billing', description: 'billingDescription' },
  '/admin/waitlist': { label: 'waitlist', description: 'waitlistDescription' },
};
const CATALOGUE_SECTIONS: Readonly<Record<string, NavKey>> = { Management: 'management' };

/** A key in `englishOnly.shell.nav`. */
type EnglishOnlyNavKey = 'orgs' | 'orgsDescription';

/**
 * Staff items whose words name the tenant (#1450). They stay English (§138),
 * but come from the catalogue's English-only strings, so an app can reword
 * them with `overridePlatformMessages('en', …)`. The pseudo-locale leaves
 * them as English.
 */
const ENGLISH_ONLY_ITEMS: Readonly<
  Record<string, { label: EnglishOnlyNavKey; description: EnglishOnlyNavKey }>
> = {
  '/admin/orgs': { label: 'orgs', description: 'orgsDescription' },
};

/** A section's heading: the catalogue's word for a section listed above, else its title. */
function sectionHeading(title: string, t: (key: NavKey) => string): string {
  return Object.hasOwn(CATALOGUE_SECTIONS, title) ? t(CATALOGUE_SECTIONS[title]) : title;
}

/**
 * The items listed above with the catalogue's words, the rest as given. The
 * href, the tier and everything the sidebar decides by are untouched.
 */
export function itemsInLanguage(
  sections: NavSection[],
  t: (key: NavKey) => string,
  tEnglish: (key: EnglishOnlyNavKey) => string
): NavSection[] {
  const item = (navItem: NavItem): NavItem => {
    const keys = Object.hasOwn(CATALOGUE_ITEMS, navItem.href)
      ? CATALOGUE_ITEMS[navItem.href]
      : null;
    if (keys) return { ...navItem, label: t(keys.label), description: t(keys.description) };
    const english = Object.hasOwn(ENGLISH_ONLY_ITEMS, navItem.href)
      ? ENGLISH_ONLY_ITEMS[navItem.href]
      : null;
    return english
      ? { ...navItem, label: tEnglish(english.label), description: tEnglish(english.description) }
      : navItem;
  };
  return sections.map((section) => ({
    ...section,
    ...(section.items ? { items: section.items.map(item) } : {}),
    ...(section.subgroups
      ? { subgroups: section.subgroups.map((g) => ({ ...g, items: g.items.map(item) })) }
      : {}),
  }));
}

const EXECUTION_BADGE_POLL_MS = 15_000;

/**
 * Polls the counts aggregate endpoint once per tick and returns the raw
 * per-status map. Callers sum the keys they care about — keeps the hook
 * generic and lets the badge mapping live at the call site.
 *
 * Note: `pathname` is intentionally NOT a dep. The interval and the
 * visibilitychange listener already cover refresh; refetching on every
 * admin nav click amplified the request burst that motivated this hook.
 */
function useExecutionCounts(
  statuses: readonly string[],
  enabled: boolean
): Record<string, number> | undefined {
  const [counts, setCounts] = useState<Record<string, number> | undefined>();
  const key = statuses.join(',');

  useEffect(() => {
    // The counts endpoint is a platform surface. An org viewer would be
    // refused it every poll, logging a 403 each time, for badges on items
    // they are not shown.
    if (!enabled) return;
    let cancelled = false;
    let controller: AbortController | null = null;

    const fetchCounts = async () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      controller?.abort();
      controller = new AbortController();
      const signal = controller.signal;
      try {
        const res = await fetch(`${API.ADMIN.ORCHESTRATION.EXECUTION_COUNTS}?statuses=${key}`, {
          credentials: 'same-origin',
          signal,
        });
        if (!res.ok) return;
        const envelope: unknown = await res.json();
        const data =
          envelope && typeof envelope === 'object' ? (envelope as { data?: unknown }).data : null;
        const parsed = executionCountsResponseSchema.safeParse(data);
        if (!parsed.success) return;
        if (!cancelled && !signal.aborted) setCounts(parsed.data.counts);
      } catch {
        // ignored — aborts and transient failures should not blank the badge
      }
    };

    void fetchCounts();
    const intervalId = setInterval(() => void fetchCounts(), EXECUTION_BADGE_POLL_MS);

    const onVisibility = () => {
      if (document.visibilityState === 'visible') void fetchCounts();
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      cancelled = true;
      controller?.abort();
      clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [key, enabled]);

  return counts;
}

function sumCounts(
  counts: Record<string, number> | undefined,
  statuses: readonly string[]
): number | undefined {
  if (!counts) return undefined;
  return statuses.reduce((acc, status) => acc + (counts[status] ?? 0), 0);
}

const APPROVAL_STATUSES = ['paused_for_approval'] as const;
const IN_PROGRESS_STATUSES = ['pending', 'running'] as const;
const BADGE_STATUSES = [...APPROVAL_STATUSES, ...IN_PROGRESS_STATUSES] as const;

function injectBadges<S extends NavSection>(
  sections: S[],
  badges: Record<string, number | undefined>
): S[] {
  const withBadge = (item: NavItem): NavItem => {
    const badge = badges[item.href];
    return badge != null ? { ...item, badge } : item;
  };
  return sections.map((section) => ({
    ...section,
    ...(section.items ? { items: section.items.map(withBadge) } : {}),
    ...(section.subgroups
      ? {
          subgroups: section.subgroups.map((group) => ({
            ...group,
            items: group.items.map(withBadge),
          })),
        }
      : {}),
  }));
}

/**
 * How many subdomain names await review (§140 t-1137), for the Subdomains
 * badge: the review queue's `meta.total`, polled as the execution counts
 * are. Platform viewers at `multi` only, since the route refuses anyone
 * else and the item is not shown at `single`.
 */
function useSubdomainReviewCount(enabled: boolean): number | undefined {
  const [count, setCount] = useState<number | undefined>();

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let controller: AbortController | null = null;

    const fetchCount = async () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      controller?.abort();
      controller = new AbortController();
      const signal = controller.signal;
      try {
        const res = await fetch(`${API.ADMIN.SUBDOMAINS}?status=HELD_FOR_REVIEW&limit=1`, {
          credentials: 'same-origin',
          signal,
        });
        if (!res.ok) return;
        const envelope: unknown = await res.json();
        const meta =
          envelope && typeof envelope === 'object' && 'meta' in envelope ? envelope.meta : null;
        const parsed = parsePaginationMeta(meta);
        if (!parsed) return;
        if (!cancelled && !signal.aborted) setCount(parsed.total);
      } catch {
        // ignored — aborts and transient failures should not blank the badge
      }
    };

    void fetchCount();
    const intervalId = setInterval(() => void fetchCount(), EXECUTION_BADGE_POLL_MS);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void fetchCount();
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      cancelled = true;
      controller?.abort();
      clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [enabled]);

  return count;
}

/**
 * The sections a viewer other than a platform admin may see: the items marked
 * with a tier they hold whose page is listed in a tier they hold, and the
 * subgroups and sections that still hold one. For an org admin that is the
 * items marked `tier: 'org'` over org-tier pages, as before t-999; for a holder
 * of a fork's named tier, the items and pages declared for it. Both see the
 * items over a page open to every admin viewer (t-1091). An item whose
 * page, or which itself, requires an entitlement switch is kept only where the
 * reach records the viewer's org meeting it (§135 t-1034). A platform viewer
 * gets the same array back, untouched.
 */
export function sectionsForViewer(
  sections: NavSection[],
  reach: AdminReach,
  orgTierPages: readonly string[],
  namedTierPages: readonly NamedTierAdminPage[] = [],
  pageRequirements: readonly AdminPageRequirement[] = [],
  lockedSwitches: readonly LockedAdminSwitch[] = [],
  everyViewerPages: readonly string[] = EVERY_VIEWER_ADMIN_PAGES
): NavSection[] {
  if (reach === 'platform') return sections;
  const reachable = (items: NavItem[]) =>
    items.filter((item) => {
      const page = item.href.split(/[?#]/)[0];
      // A page every admitted viewer opens (t-1091, and a fork's, #1456),
      // shown to anyone the policy admitted to a tier, as the layout and the
      // gate let them in.
      if (isEveryViewerAdminPage(page, everyViewerPages)) return reach.tiers.length > 0;
      return (
        (reachesTier(reach, item.tier, item.requires) &&
          reachesTier(
            reach,
            adminPageTierOf(page, orgTierPages, namedTierPages),
            adminPageRequirementOf(page, orgTierPages, pageRequirements)
          )) ||
        lockedNavItemSwitch(
          item,
          reach,
          orgTierPages,
          namedTierPages,
          pageRequirements,
          lockedSwitches
        ) !== null
      );
    });
  return sections.flatMap((section) => {
    const items = section.items ? reachable(section.items) : undefined;
    const subgroups = section.subgroups
      ?.map((group) => ({ ...group, items: reachable(group.items) }))
      .filter((group) => group.items.length > 0);
    if (!items?.length && !subgroups?.length) return [];
    return [
      {
        ...section,
        items: items?.length ? items : undefined,
        subgroups: subgroups?.length ? subgroups : undefined,
      },
    ];
  });
}

/**
 * The locked switch an item is shown locked by for this reach (§135 t-1053),
 * or `null`. Set only when the item, and its page, are of tiers the reach
 * holds and a switch in `lockedSwitches` is the one thing missing, so an item
 * closed for any other reason is still hidden. A platform reach locks nothing.
 */
export function lockedNavItemSwitch(
  item: NavItem,
  reach: AdminReach,
  orgTierPages: readonly string[],
  namedTierPages: readonly NamedTierAdminPage[],
  pageRequirements: readonly AdminPageRequirement[],
  lockedSwitches: readonly LockedAdminSwitch[]
): LockedAdminSwitch | null {
  if (reach === 'platform' || lockedSwitches.length === 0) return null;
  const page = item.href.split(/[?#]/)[0];
  const pageTier = adminPageTierOf(page, orgTierPages, namedTierPages);
  const pageRequires = adminPageRequirementOf(page, orgTierPages, pageRequirements);
  // Closed for a reason other than a switch: hidden, as before.
  if (!reachesTier(reach, item.tier) || !reachesTier(reach, pageTier)) return null;
  const itemOpens = reachesTier(reach, item.tier, item.requires);
  const pageOpens = reachesTier(reach, pageTier, pageRequires);
  if (itemOpens && pageOpens) return null;
  const byItem = itemOpens
    ? null
    : lockedSwitchFor(reach, item.tier, item.requires, lockedSwitches);
  const byPage = pageOpens ? null : lockedSwitchFor(reach, pageTier, pageRequires, lockedSwitches);
  // Each closing switch must be a locked one; one the app hides hides the item.
  if ((!itemOpens && !byItem) || (!pageOpens && !byPage)) return null;
  return byItem ?? byPage;
}

/** The default for {@link AdminSidebarProps.namedTierPages}: one array, so the memo below is not rebuilt each render. */
const NO_NAMED_TIER_PAGES: readonly NamedTierAdminPage[] = Object.freeze([]);
/** The default for {@link AdminSidebarProps.pageRequirements}, for the same reason. */
const NO_PAGE_REQUIREMENTS: readonly AdminPageRequirement[] = Object.freeze([]);
/** The default for {@link AdminSidebarProps.lockedSwitches}, for the same reason. */
const NO_LOCKED_SWITCHES: readonly LockedAdminSwitch[] = Object.freeze([]);

export function AdminSidebar({
  className,
  reach,
  orgTierPages,
  namedTierPages = NO_NAMED_TIER_PAGES,
  pageRequirements = NO_PAGE_REQUIREMENTS,
  lockedSwitches = NO_LOCKED_SWITCHES,
  everyViewerPages = EVERY_VIEWER_ADMIN_PAGES,
  multiTenant = false,
  waitlistEnabled = false,
  billingEnabled = false,
  aiChargingEnabled = false,
}: AdminSidebarProps) {
  const t = useTranslations('admin.shell');
  const tNav = useTranslations('admin.nav');
  const tEnglishNav = useTranslations('englishOnly.shell.nav');
  const tLayout = useTranslations('layout.nav');
  const pathname = usePathname();
  const router = useRouter();
  // Remembered per person in this browser (#1390). Read as `unknown` and
  // checked, because anything may be stored under the key.
  const [storedCollapsed, setStoredCollapsed] = useLocalStorage<unknown>(COLLAPSED_KEY, false);
  const [storedOpenGroups, setStoredOpenGroups] = useLocalStorage<unknown>(OPEN_GROUPS_KEY, {});
  const openGroups = useMemo(() => openGroupsFrom(storedOpenGroups), [storedOpenGroups]);
  const setGroupOpen = useCallback(
    (label: string, open: boolean) => setStoredOpenGroups({ ...openGroups, [label]: open }),
    [openGroups, setStoredOpenGroups]
  );
  // Below `md` the sidebar is an off-canvas menu the header opens. It always
  // shows its labels: the icon rail is a choice for wide screens.
  const { open: mobileOpen, setOpen: setMobileOpen } = useAdminMobileNav();
  const collapsed = storedCollapsed === true && !mobileOpen;
  const [query, setQuery] = useState('');
  const filterRef = useRef<HTMLInputElement>(null);
  // Set by the rail's search icon: focus the filter once the sidebar has
  // expanded and drawn it.
  const [focusFilterPending, setFocusFilterPending] = useState(false);
  const counts = useExecutionCounts(BADGE_STATUSES, reach === 'platform');
  const approvalCount = sumCounts(counts, APPROVAL_STATUSES);
  const inProgressCount = sumCounts(counts, IN_PROGRESS_STATUSES);
  const subdomainReviewCount = useSubdomainReviewCount(reach === 'platform' && multiTenant);
  const sections = useMemo(
    () =>
      // Core sections first, then any app-registered sections. Registration
      // is module-import-time and synchronous, so reading it during render is
      // safe — see lib/admin-nav/registry.ts.
      // The app's arrangement (#1391) runs last, on what the viewer is shown,
      // so it moves pages and never decides who sees them. A page it omits
      // (#1420) is gone from the sidebar and from Go to, which filters these.
      injectBadges(
        arrangeNavSections(
          itemsInLanguage(
            sectionsForViewer(
              sectionsForCapabilities(
                sectionsForMode([...coreNavSections, ...getRegisteredNavSections()], multiTenant),
                { waitlistEnabled, billingEnabled, aiChargingEnabled }
              ),
              reach,
              orgTierPages,
              namedTierPages,
              pageRequirements,
              lockedSwitches,
              everyViewerPages
            ),
            tNav,
            tEnglishNav
          ),
          getNavArrangement(),
          reach
        ),
        {
          '/admin/orchestration/approvals': approvalCount,
          '/admin/orchestration/executions': inProgressCount,
          '/admin/subdomains': subdomainReviewCount,
        }
      ),
    [
      approvalCount,
      inProgressCount,
      subdomainReviewCount,
      reach,
      orgTierPages,
      namedTierPages,
      pageRequirements,
      lockedSwitches,
      everyViewerPages,
      multiTenant,
      waitlistEnabled,
      billingEnabled,
      aiChargingEnabled,
      tNav,
      tEnglishNav,
    ]
  );
  // Which shown items are locked, by href, for every item renderer below.
  const lockedItems = useMemo(() => {
    const map = new Map<string, LockedAdminSwitch>();
    if (lockedSwitches.length === 0) return map;
    for (const section of sections) {
      const items = [
        ...(section.items ?? []),
        ...(section.subgroups ?? []).flatMap((g) => g.items),
      ];
      for (const item of items) {
        const locked = lockedNavItemSwitch(
          item,
          reach,
          orgTierPages,
          namedTierPages,
          pageRequirements,
          lockedSwitches
        );
        if (locked) map.set(item.href, locked);
      }
    }
    return map;
  }, [sections, reach, orgTierPages, namedTierPages, pageRequirements, lockedSwitches]);

  const shownSections = useMemo(() => filterNavSections(sections, query), [sections, query]);
  // The app's way back for this viewer (#1455): its name, the platform's
  // (`null`), or none (`false`).
  const appBack = getNavBackLabel()?.({ platform: reach === 'platform', multiTenant }) ?? null;
  const backDestination: string | false =
    appBack === null ? authLandingLabel(tLayout('dashboard')) : appBack;
  const filtering = query.trim() !== '';

  // A page change closes the phone menu and clears the filter.
  useEffect(() => {
    setMobileOpen(false);
    setQuery('');
  }, [pathname, setMobileOpen]);

  // Escape closes the phone menu; `/` anywhere but a text field focuses the
  // filter, expanding the rail first.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && mobileOpen) {
        setMobileOpen(false);
        return;
      }
      if (
        event.key === '/' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !isTypingTarget(event.target)
      ) {
        event.preventDefault();
        // Below `md` the field is in the closed menu, so open it first.
        if (!isWideScreen()) setMobileOpen(true);
        else if (storedCollapsed === true) setStoredCollapsed(false);
        setFocusFilterPending(true);
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [mobileOpen, setMobileOpen, storedCollapsed, setStoredCollapsed]);

  useEffect(() => {
    if (!focusFilterPending || collapsed) return;
    filterRef.current?.focus();
    setFocusFilterPending(false);
  }, [focusFilterPending, collapsed]);

  function expandAndSearch() {
    setStoredCollapsed(false);
    setFocusFilterPending(true);
  }

  function onFilterKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape' && query !== '') {
      // Clears the filter first; a second Escape closes the phone menu.
      event.stopPropagation();
      event.nativeEvent.stopImmediatePropagation();
      setQuery('');
    } else if (event.key === 'Enter') {
      const first = itemsOf(shownSections).find((item) => !lockedItems.has(item.href));
      if (filtering && first) {
        event.preventDefault();
        router.push(first.href);
        // Done here, not only on the page change: the match may be the page
        // already open, and then the pathname does not change.
        setMobileOpen(false);
        setQuery('');
      }
    }
  }

  return (
    <LockedItemsContext.Provider value={lockedItems}>
      {/* Below `md`, the backdrop behind the open menu; a click on it closes the menu. */}
      {mobileOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/50 md:hidden"
          onClick={() => setMobileOpen(false)}
          aria-hidden="true"
          data-testid="admin-sidebar-backdrop"
        />
      )}
      <aside
        id={ADMIN_SIDEBAR_ID}
        aria-label={t('admin')}
        className={cn(
          'bg-background md:bg-muted/30 border-r transition-all duration-300',
          // Below `md`: a menu over the page, off screen and out of the tab
          // order until the header's button opens it.
          'fixed inset-y-0 left-0 z-50 w-64 md:static md:z-auto md:translate-x-0',
          mobileOpen ? 'translate-x-0' : 'max-md:invisible max-md:-translate-x-full',
          collapsed ? 'md:w-16' : 'md:w-64',
          className
        )}
      >
        <div className="flex h-full flex-col">
          {/* Header */}
          <div className="flex h-16 items-center justify-between border-b px-4">
            {!collapsed && (
              <Link href="/admin" className="text-lg font-semibold">
                {t('admin')}
              </Link>
            )}
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setStoredCollapsed(!collapsed)}
              className={cn('hidden h-8 w-8 md:inline-flex', collapsed && 'mx-auto')}
              aria-label={collapsed ? t('expandSidebar') : t('collapseSidebar')}
            >
              {collapsed ? (
                <ChevronRight className="h-4 w-4" />
              ) : (
                <ChevronLeft className="h-4 w-4" />
              )}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setMobileOpen(false)}
              className="h-8 w-8 md:hidden"
              aria-label={t('closeNavigation')}
            >
              <X className="h-4 w-4" />
            </Button>
          </div>

          {/* "Go to": filter the pages by name (#1390). */}
          <div className="px-4 pt-4">
            {collapsed ? (
              <Button
                variant="ghost"
                size="icon"
                onClick={expandAndSearch}
                className="mx-auto flex h-9 w-9"
                aria-label={t('goTo')}
                title={t('goTo')}
              >
                <Search className="h-5 w-5" />
              </Button>
            ) : (
              <div className="relative">
                <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2" />
                <input
                  ref={filterRef}
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={onFilterKeyDown}
                  placeholder={t('goToPlaceholder')}
                  aria-label={t('goTo')}
                  title={t('goToHint')}
                  className="border-input bg-background placeholder:text-muted-foreground focus-visible:ring-ring h-9 w-full rounded-md border pr-8 pl-8 text-sm focus-visible:ring-2 focus-visible:outline-none"
                />
                {/* Out of the way of the field's own clear button once typed in. */}
                {query === '' && (
                  <kbd className="text-muted-foreground pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 rounded border px-1.5 text-[10px] leading-4">
                    /
                  </kbd>
                )}
              </div>
            )}
          </div>

          {/* Navigation */}
          <nav className="flex-1 space-y-6 overflow-y-auto p-4">
            {filtering && shownSections.length === 0 && (
              <p className="text-muted-foreground px-2 text-sm" role="status">
                {t('noPagesMatch', { query: query.trim() })}
              </p>
            )}
            {shownSections.map((section) => (
              <div key={section.title}>
                {!collapsed && !section.untitled && (
                  <h3
                    // A custom node carries no text of its own (a wordmark image,
                    // say), so `title` stays the accessible name for the heading.
                    aria-label={section.titleNode ? section.title : undefined}
                    className={cn(
                      'mb-2 px-2',
                      !section.titleNode &&
                        'text-muted-foreground text-xs font-semibold tracking-wider uppercase'
                    )}
                  >
                    {section.titleNode ?? sectionHeading(section.title, tNav)}
                  </h3>
                )}
                {section.items && (
                  <NavItemList items={section.items} pathname={pathname} collapsed={collapsed} />
                )}
                {section.subgroups && (
                  <ul className="space-y-0.5">
                    {section.subgroups.map((group) =>
                      group.label ? (
                        <CollapsibleSubgroup
                          key={group.label}
                          group={group}
                          pathname={pathname}
                          collapsed={collapsed}
                          storedOpen={openGroups[group.label]}
                          onToggle={setGroupOpen}
                          forceOpen={filtering}
                        />
                      ) : (
                        group.items.map((item) => {
                          const active = isItemActive(item, pathname);
                          const Icon = item.icon;
                          return (
                            <li key={item.href}>
                              <LockedOr item={item} collapsed={collapsed}>
                                <Link
                                  href={item.href}
                                  className={cn(
                                    'flex items-center gap-3 rounded-md px-2 py-2 text-sm font-medium transition-colors',
                                    active
                                      ? 'bg-primary text-primary-foreground'
                                      : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground',
                                    collapsed && 'justify-center'
                                  )}
                                  title={collapsed ? item.label : undefined}
                                  aria-current={active ? 'page' : undefined}
                                >
                                  <Icon className="h-5 w-5 shrink-0" />
                                  {!collapsed && <span>{item.label}</span>}
                                </Link>
                              </LockedOr>
                            </li>
                          );
                        })
                      )
                    )}
                  </ul>
                )}
              </div>
            ))}
          </nav>

          {/* Footer: the way back, unless the app leaves it out for this viewer (#1455). */}
          {backDestination !== false && (
            <div className="border-t p-4">
              <Link
                href={AUTH_LANDING_ROUTE}
                className={cn(
                  'text-muted-foreground hover:text-foreground flex items-center gap-2 text-sm transition-colors',
                  collapsed && 'justify-center'
                )}
              >
                <ChevronLeft className="h-4 w-4" />
                {!collapsed && <span>{t('backTo', { destination: backDestination })}</span>}
              </Link>
            </div>
          )}
        </div>
      </aside>
    </LockedItemsContext.Provider>
  );
}
