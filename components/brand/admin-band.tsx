/**
 * The admin band: a full-width strip a fork can put across the top of the
 * admin console, above the sidebar and the page.
 *
 * **Fork-owned scaffold.** Sunrise ships the band rendering nothing and the
 * switch off, and does not change this file after release, so your edits here
 * merge cleanly on upgrade. The stable contract is the three exports, not
 * their bodies.
 *
 * - `AdminBand` renders the band. The layout hands it the same two values it
 *   hands the admin header: `orgName`, the org being acted in (given at
 *   `TENANCY_MODE=multi` only), and `orgTierPages`, the org-tier page
 *   patterns. The header names the org on org-tier pages only, because a
 *   platform page is install-wide; to do the same, render the name only where
 *   `adminPageTier(usePathname(), orgTierPages) === 'org'` (from
 *   `@/lib/auth/admin-tier`), in a client component.
 * - `adminBandCarriesHeaderActions`: set it to `true` when your band shows the
 *   user actions (theme toggle and account menu, `<HeaderActions />` from
 *   `@/components/layouts/header-actions`) and the org being acted in. The
 *   admin header then leaves both out, so they are not shown twice. Leave it
 *   `false` for a band that only carries your brand.
 *
 * For example, a band that takes over the header's actions:
 *
 * ```tsx
 * import { HeaderActions } from '@/components/layouts/header-actions';
 * import { BrandMark } from '@/components/brand/brand-mark';
 *
 * export const adminBandCarriesHeaderActions = true;
 *
 * export function AdminBand({ orgName }: AdminBandProps) {
 *   return (
 *     <div className="flex items-center justify-between bg-primary px-6 py-2 text-primary-foreground">
 *       <BrandMark />
 *       <div className="flex items-center gap-3">
 *         {orgName && <span>{orgName}</span>}
 *         <HeaderActions />
 *       </div>
 *     </div>
 *   );
 * }
 * ```
 *
 * The band's height comes out of the screen: the sidebar and the page scroll
 * in what is left below it.
 *
 * Lives in `components/` (not `lib/app/`) because the `lib/app/**` ESLint
 * boundary bans runtime `next/*` imports and a logo commonly needs
 * `next/image`.
 *
 * Full guide: CUSTOMIZATION.md §2.
 */

export interface AdminBandProps {
  /** The org being acted in, at `TENANCY_MODE=multi` only. */
  orgName?: string;
  /** Every org-tier page pattern, core's and the fork's, as the layout read them. */
  orgTierPages: readonly string[];
}

/**
 * When `true`, the admin header leaves out the user actions and the org being
 * acted in, because the band shows them. Off by default.
 */
export const adminBandCarriesHeaderActions: boolean = false;

/** Full-width band above the admin sidebar and page. Renders nothing by default. */
export function AdminBand(_props: AdminBandProps): React.ReactNode {
  return null;
}
