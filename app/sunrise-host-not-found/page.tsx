import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

export const metadata: Metadata = { robots: { index: false, follow: false } };

/**
 * Where the proxy rewrites a page request on a host that names no org
 * (§140 t-1138): an org subdomain no org holds, a held or released one, or a
 * suspended org's. It renders the app's own not-found page with a 404.
 *
 * A real, static route rather than an unmatched path, so a fork's root
 * catch-all (`[...slug]`) cannot answer it instead. Visiting it directly is
 * the same 404. See `lib/tenancy/host-proxy.ts` (`HOST_NOT_FOUND_PATH`).
 */
export default function HostNotFoundPage(): never {
  notFound();
}
