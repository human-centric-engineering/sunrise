# Admin Dashboard Overview

## Purpose

The admin dashboard provides system administrators with tools to manage users, feature flags, and monitor application health. It is a dedicated route group (`/admin`) with role-based access control restricting access to users with the `ADMIN` role.

## Route Structure

```
app/admin/
├── layout.tsx          # Admin layout with sidebar/header, role check
├── page.tsx            # Redirects to /admin/overview
├── loading.tsx         # Loading skeleton UI
├── error.tsx           # Error boundary with recovery actions
├── overview/
│   └── page.tsx        # Dashboard: user stats, health status, version info
├── users/
│   ├── page.tsx        # User management tabs (users + invitations)
│   ├── [id]/
│   │   ├── page.tsx    # View user profile (read-only)
│   │   └── edit/
│   │       └── page.tsx  # Edit individual user
│   └── invite/
│       └── page.tsx    # Send new invitation
├── features/
│   └── page.tsx        # Feature flag management
└── logs/
    └── page.tsx        # Application logs viewer
```

## Access Control

The admin layout (`app/admin/layout.tsx`) asks the authorization policy
(`canAdminister`, `lib/auth/authorization.ts`) whether the session may use the
page:

- unauthenticated → `/login`;
- a platform admin → every page;
- an org OWNER/ADMIN at `multi` → only the pages listed in
  `ORG_TIER_ADMIN_PAGES` (`lib/auth/admin-tier.ts`). That list ships empty, so
  today this is nobody;
- everyone else → the auth landing route.

The layout runs on a full page load only, so `AdminTierGate` repeats the page
check on in-app navigation. See
[Authorization → Admin tiers](../auth/authorization.md#admin-tiers).

All admin API endpoints (`/api/v1/admin/*`) use `withAdminAuth()` from `lib/auth/guards.ts`, providing defense-in-depth security.

## Layout Components

```mermaid
graph LR
    A[Admin Layout] --> F[AdminBand]
    A --> B[AdminSidebar]
    A --> C[Main Content Area]
    C --> D[AdminHeader]
    C --> E[Page Content]
```

### AdminBand

A fork-owned scaffold (`components/brand/admin-band.tsx`), rendered full width
above the sidebar and the page. It ships rendering nothing, so the console is
unchanged until a fork fills it. The layout hands it `orgName` (the acting
org, at `multi`) and `orgTierPages`. When the fork sets
`adminBandCarriesHeaderActions` to `true`, the layout passes `actionsInBand`
to `AdminHeader`, which then leaves out the acting org and the user actions
because the band shows them; the band renders them with the same
`<ActingOrgLabel>` (`components/admin/acting-org-label.tsx`) and
`<HeaderActions>` the header uses. See `CUSTOMIZATION.md` §2.

### AdminSidebar

Client component (`components/admin/admin-sidebar.tsx`) providing navigation:

- **Collapsible**: Toggle between expanded (256px) and collapsed (64px) states. The choice is remembered in this browser (`localStorage` key `sunrise.admin-sidebar.collapsed`, #1390); with nothing stored it opens expanded
- **Subgroups remember being opened**: a subgroup (Build, Operate, …) opens on an active child or a badge, and otherwise as the person last left it (`sunrise.admin-sidebar.open-groups`, by label). A stored choice to close it wins over an active child; a badge still opens it
- **Go to filter**: a field at the top matches each item's label and description, every word of the query in any order. Matching subgroups open while it filters, sections with no match drop out, and Enter goes to the first match. `/` focuses it from anywhere but a text field; Escape clears it. On the collapsed rail it is a search icon that expands the sidebar and focuses the field. A page change clears it
- **App arrangement**: an app may regroup the items, core's included, with `registerNavArrangement()` from `initAppNav()` (`lib/app/admin-nav.ts`, #1391). `arrangeNavSections()` applies it last, after the viewer, mode, capability and lock rules, so it moves items and decides nothing about who sees them: its pinned pages, then its groups, come first, a `staff` group only for a platform viewer, and every item it neither places nor omits stays in its own section after them. Its `omit` list (#1420) names core pages, by href, that the app has replaced: they are drawn nowhere, Go to included, while the pages and their routes still open. Its `pinned` list (#1454) names pages, by href, drawn before every group with no heading (an app's Home, say), under the same visibility and omit rules. See `CUSTOMIZATION.md` §4
- **Way back**: the sidebar's foot links to the auth landing. An app may rename the destination or leave the link out, per viewer, with `registerNavBackLabel()` (#1455): a function of `{ platform, multiTenant }` returning a name, `null` for the platform's own, or `false` for no link. See `CUSTOMIZATION.md` §4.
- **Phone layout**: below the `md` breakpoint (768px) the sidebar is an off-canvas menu over the page, off screen and out of the tab order until the menu button in `AdminHeader` opens it. It always shows labels there, whatever the collapse. It closes on navigation, on Escape (after clearing the filter), from its close button, and from the backdrop. The open state is shared through `AdminMobileNavProvider` (`components/admin/admin-mobile-nav.tsx`), which the layout wraps around both
- **Active state**: Highlights current route based on pathname matching
- **Viewer reach**: takes a required `reach` from the layout (`requestAdminReach()`): a platform viewer sees every item; anyone else only the items marked with a tier they hold whose page is in a tier they hold — `tier: 'org'` for an org admin, a fork's named tier for its holders (t-999)
- **Sections**:
  - Overview: Dashboard
  - Management: Users, Feature Flags
  - System: Logs
- **Footer**: Link back to main dashboard

### AdminHeader

Client component (`components/admin/admin-header.tsx`) providing:

- **Breadcrumb navigation**: Auto-generated from URL pathname. A segment's label comes from, in order: a `<BreadcrumbLabel>` the page registered (`components/admin/breadcrumb-context.tsx`, for record ids), the fork's `appSegmentLabels` (`lib/app/admin-breadcrumbs.ts`), core's own labels, then the segment title-cased (a segment with a digit, almost always a record id, is left as typed). The page title uses only the first three, so it never shows a title-cased id; it falls back to "Admin"
- **Menu button**: below `md` only, opens the sidebar as an off-canvas menu (`AdminMobileNavButton`)
- **Header slot**: an empty `#admin-header-slot` beside the user actions, which a page can render into with `createPortal`
- **Page title**: Derived from route or explicitly set
- **User actions**: Session controls via `HeaderActions` component, with the acting org beside them at `multi`. Both are left out when `actionsInBand` is set, because the fork's admin band shows them

### App admin banners

Strips an app lists in `lib/app/admin-banners.ts` (`appAdminBanners`, ships
empty), drawn by `<AppAdminBanners>` (`components/admin/app-admin-banners.tsx`)
under `AdminHeader` and above the config-health and in-flight strips, in list
order. After the layout has admitted the viewer, it runs every banner's
`render()` at once through `loadAdminBanners()` (`lib/admin-banners/load.ts`),
alongside its own reads. A banner that returns `null`, `undefined` or `false`
is left out. One that throws or rejects is logged with its `id` and left out,
and the page and the other banners still render. Only `render()` itself is
caught, so a banner does its reads there and returns elements that only draw.
See `CUSTOMIZATION.md` §4.

## Error Handling

The admin section includes a dedicated error boundary (`app/admin/error.tsx`) that catches errors in admin routes:

- **Logging**: Errors are logged via `logger.error()` with boundary context
- **Sentry Integration**: Tracks errors with Sentry including digest and boundary tags
- **Recovery Actions**: Provides "Try again" (calls Next's `retry()`, which re-fetches the page) and "Dashboard" (navigates to `/dashboard`) buttons
- **User Experience**: Shows a user-friendly error message via the `ErrorCard` component

## Navigation Structure

| Route             | Label         | Description                                                                                  |
| ----------------- | ------------- | -------------------------------------------------------------------------------------------- |
| `/admin/overview` | Dashboard     | User stats, health status, and the app/Sunrise version pair (see [stats.md](./stats.md))     |
| `/admin/users`    | Users         | User and invitation management                                                               |
| `/admin/features` | Feature Flags | Runtime feature toggles                                                                      |
| `/admin/logs`     | Logs          | Application log viewer                                                                       |
| `/admin/waitlist` | Waitlist      | The org's waitlist, when the app has one (see [the waitlist guide](../waitlist/overview.md)) |

## API Endpoints

All admin endpoints require authentication and ADMIN role:

| Endpoint                            | Method             | Purpose                  |
| ----------------------------------- | ------------------ | ------------------------ |
| `/api/v1/admin/stats`               | GET                | System statistics        |
| `/api/v1/admin/config-health`       | GET                | Missing config, by check |
| `/api/v1/admin/logs`                | GET                | Application logs         |
| `/api/v1/admin/feature-flags`       | GET, POST          | List/create flags        |
| `/api/v1/admin/feature-flags/[id]`  | GET, PATCH, DELETE | Manage single flag       |
| `/api/v1/admin/invitations`         | GET                | List pending invitations |
| `/api/v1/admin/invitations/[email]` | DELETE             | Cancel invitation        |

## Key Files

| File                       | Purpose                             |
| -------------------------- | ----------------------------------- |
| `types/admin.ts`           | TypeScript types for admin features |
| `lib/validations/admin.ts` | Zod schemas for validation          |
| `lib/feature-flags/`       | Feature flag utilities              |
| `lib/admin/logs.ts`        | In-memory log buffer                |

## Related Documentation

- [User Management](./user-management.md) - Managing user accounts
- [Invitations](./invitations.md) - User invitation system
- [Feature Flags](./feature-flags.md) - Runtime feature toggles
- [Logs](./logs.md) - Application log viewer
- [Stats](./stats.md) - System statistics dashboard
- [Authentication](../auth/overview.md) - Role-based access control
- [API Endpoints](../api/endpoints.md) - API documentation
