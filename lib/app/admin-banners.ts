/**
 * App admin banners.
 *
 * **Fork-owned scaffold.** Sunrise ships this empty and does NOT change it
 * after release, so your edits here merge cleanly on upgrade (the stable
 * contract is this file's export, not its body). Treat it like the other
 * `lib/app/*` seams.
 *
 * Each banner is a strip across the top of every admin page, under the admin
 * header and above Sunrise's own config-health and in-flight strips, in the
 * order listed. A plain list rather than an `initApp*` registry: there is
 * nothing to register at boot and nothing to roll back.
 *
 * The admin layout calls each banner's `render()` on every full page load,
 * all at once, for whoever may see the page. `render()` reads what it needs
 * (the session, the acting org) and returns what to draw, or `null` to show
 * nothing. A `render()` that throws or rejects is logged with its `id` and
 * left out, and the page still renders. Only that call is caught, so do the
 * reads there and return elements that just draw what they are given.
 *
 * @example
 * ```ts
 * import type { AdminBanner } from '@/lib/admin-banners/types';
 * import { renderTrialBanner } from '@/components/app/admin/trial-banner';
 *
 * export const appAdminBanners: readonly AdminBanner[] = [
 *   { id: 'trial', render: renderTrialBanner },
 * ];
 * ```
 *
 * `renderTrialBanner` lives in `components/app/**` (the reserved leaf tier),
 * not here: `lib/app/**` must stay framework-agnostic, so this file holds the
 * list and the import, never the JSX.
 *
 * Full guide: CUSTOMIZATION.md §4 · lib/admin-banners/types.ts
 */
import type { AdminBanner } from '@/lib/admin-banners/types';

export const appAdminBanners: readonly AdminBanner[] = [];
