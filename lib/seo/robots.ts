/**
 * The paths robots.txt disallows (Sunrise Issue #683): Sunrise's own, and
 * the check on the ones an app adds in `lib/app/robots.ts`.
 *
 * @see app/robots.ts
 */

/** Sunrise's own: the API, the admin and account pages, and sign-in. */
export const CORE_DISALLOWED_PATHS: readonly string[] = [
  '/api/',
  '/admin/',
  '/dashboard/',
  '/settings/',
  '/profile/',
  '/login',
  '/signup',
];

/**
 * The app's paths that robots.txt can use: `/`-prefixed, with no whitespace,
 * and not `/` alone, which would block the whole site. Trailing slashes are
 * kept, because `/s/` and `/s` block different things. A path already listed,
 * core's or the app's, is not repeated.
 */
export function appDisallowedPathsToUse(paths: readonly string[]): string[] {
  const seen = new Set(CORE_DISALLOWED_PATHS);
  return paths.filter((path) => {
    if (!path.startsWith('/') || path === '/' || /\s/.test(path)) return false;
    if (seen.has(path)) return false;
    seen.add(path);
    return true;
  });
}
