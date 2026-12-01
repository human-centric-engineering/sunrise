/**
 * The root metadata's `metadataBase` (Sunrise Issue #1205): the URL Next
 * resolves relative metadata URLs against, such as an `og:image` a page or
 * an `app/opengraph-image` file adds.
 *
 * Without it Next falls back to localhost (or, on Vercel, the deployment's
 * own URL), so a shared link off Vercel unfurls with a broken preview. It is
 * one URL per build: a page served on an org's subdomain or custom domain
 * (§140) still resolves against the install's.
 *
 * @see app/layout.tsx
 */

/**
 * `NEXT_PUBLIC_APP_URL` as a URL, or `undefined` when it is unset or blank,
 * which leaves Next its own fallback: the deployment's URL on Vercel,
 * localhost elsewhere. A value that is set but is not a URL throws, naming
 * the variable, rather than letting every shared link point somewhere wrong.
 */
export function resolveMetadataBase(configured: string | undefined): URL | undefined {
  const value = configured?.trim();
  if (!value) return undefined;
  try {
    return new URL(value);
  } catch {
    throw new Error(`NEXT_PUBLIC_APP_URL is not a valid URL: "${value}"`);
  }
}
