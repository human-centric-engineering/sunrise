/**
 * The app's own view of the access explainer at `/admin/access` (§143).
 *
 * **Fork-owned scaffold** — Sunrise ships this `null` (= draw it with
 * Sunrise's `AccessExplainerView`) and does NOT change this file after
 * release, so your edits here merge cleanly on upgrade (the stable contract is
 * this file's export and `AccessExplainerViewProps`, not its value).
 *
 * Sunrise's view lists each admin page by its route pattern, which suits the
 * developers of an install. Set this when the people reading it are your
 * customers' admins, and you want to draw the same answer in your own terms:
 * by area, by package, with no routes shown.
 *
 * `/admin/access` is the one admin page every viewer the console admits may
 * open, so this is where to draw it rather than a page of your own, which a
 * named-tier holder could not open. The page still loads
 * `GET /api/v1/admin/access`, checks it against the schema, draws the heading,
 * and says so when the load fails. Your view only draws a loaded response,
 * and gets `AccessExplainerViewProps`:
 *
 * - `explainer` — the response, already narrowed to this viewer's slice. Draw
 *   what it holds and nothing more; a section missing from it is one this
 *   viewer does not get.
 * - `orgName` — the org the viewer entered, or `null` (a platform admin, or a
 *   single-tenant install).
 * - `searchParams` — the page's query string, for a view with tabs or filters.
 *
 * It may be a server or a client component. Keep it in
 * `components/app/`, and import only its type here. A view that throws is not
 * caught: the page shows the admin error page instead, as any page would, so
 * check for the optional parts of the response (`areas`, `switches`, `you`…)
 * rather than assume them; which ones a viewer gets depends on who they are.
 *
 * To change the words or the grouping and keep Sunrise's view, use
 * `lib/app/access-explainer.ts` instead. Neither opens or closes anything.
 *
 * @example
 * ```ts
 * import { AppAccessView } from '@/components/app/access/app-access-view';
 *
 * export const appAccessExplainerView: AccessExplainerViewComponent | null = AppAccessView;
 * ```
 *
 * Full guide: .context/auth/access-explainer.md · CUSTOMIZATION.md §4
 */
import type { AccessExplainerViewComponent } from '@/components/admin/access-explainer/access-explainer-view';

/** The view that draws `/admin/access`. `null` = Sunrise's `AccessExplainerView`. */
export const appAccessExplainerView: AccessExplainerViewComponent | null = null;
