/**
 * App robots.txt additions.
 *
 * **Fork-owned scaffold.** Sunrise ships this empty and does NOT change it
 * after release, so your edits here merge cleanly on upgrade (the stable
 * contract is this file's export, not its value).
 *
 * Paths search engines must not crawl, added to the `Disallow` list in
 * `app/robots.ts` after Sunrise's own (`/api/`, `/admin/`, the account pages,
 * sign-in). For example a private share link:
 *
 * ```ts
 * export const appDisallowedPaths: string[] = ['/s/'];
 * ```
 *
 * Give each as robots.txt reads it: it is a prefix, and a trailing slash
 * matters (`/s/` blocks `/s/abc` but not `/s`; `/s` blocks both and also
 * `/search`). An entry that is not a `/`-prefixed path, or is `/` alone (which
 * would block the whole site), is dropped.
 *
 * `Disallow` keeps a well-behaved crawler out; it does not hide or protect a
 * page. Anything private still needs its own auth.
 *
 * Boundary-clean: a plain string array (no imports).
 *
 * Full guide: CUSTOMIZATION.md §4 · .context/seo/overview.md
 */
export const appDisallowedPaths: string[] = [];
