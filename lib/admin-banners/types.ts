/**
 * Admin banners (fork-readiness seam, Sunrise Issue #1360).
 *
 * A banner is a strip an app shows across the top of every admin page, under
 * the admin header: "Trial account, ends 12 March", "Payment overdue", "This
 * org is read-only during a migration". Sunrise draws its own strips in the
 * same place (support session, member view, config health, in-flight
 * executions); an app lists its own in `lib/app/admin-banners.ts`.
 *
 * @see lib/app/admin-banners.ts — the fork-owned list, shipped empty
 * @see lib/admin-banners/load.ts — how the admin layout runs them
 */

import type { ReactNode } from 'react';

/** One app banner. */
export interface AdminBanner {
  /** Stable key, used as the React key and in the log when the banner fails. */
  id: string;
  /**
   * Reads what the banner needs and returns what to draw, or `null` when it
   * has nothing to say. It takes no arguments: read the session or the acting
   * org yourself, as Sunrise's own strips do.
   *
   * The admin layout calls it on every full page load, alongside the other
   * banners, after it has decided the viewer may see the page. **A throw or a
   * rejection is caught**, logged with this banner's `id`, and the banner is
   * left out, so one failing banner never takes the admin console down.
   *
   * Only this call is caught. Do the reads and anything else that can fail
   * here, and return elements that only draw what they are given. An async
   * component returned from here that throws while rendering is outside the
   * catch and fails the page.
   */
  render: () => ReactNode | Promise<ReactNode>;
}
