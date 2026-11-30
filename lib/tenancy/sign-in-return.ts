/**
 * Where a sign-in may return to (§140 t-1139).
 *
 * Sign-in happens on the install host only. An org subdomain sends a
 * signed-out visitor to `https://<install-host>/login?callbackUrl=https://acme.example.com/path`,
 * and after signing in they go back there. This decides which absolute
 * origins that `callbackUrl` may name: the install host's own, and the org
 * host it names when that host is a **live** org subdomain now. Any other
 * host, a released or held name, or a lookup that cannot be made, falls back
 * to the landing route. Without that check the sign-in page is an open
 * redirect. The binding spec is `.context/tenancy/domains.md`, "Sign in once".
 *
 * Server-only: it reads the database through the host-routing lookup. The
 * answer is passed to `safeCallbackUrl()` in the sign-in form.
 */

import { env } from '@/lib/env';
import { logger } from '@/lib/logging';
import {
  classifyHost,
  hostRoutingConfig,
  lookupSubdomainOrg,
  type HostRoutingConfig,
} from '@/lib/tenancy/host-routing';

/**
 * The origins a sign-in's `callbackUrl` may name as an absolute URL. Empty
 * when org subdomains are off, so only root-relative paths are accepted, as
 * before. Otherwise the install's origin, plus the callback's own origin when
 * it is a live org subdomain served with the install's scheme and port.
 */
export async function signInReturnOrigins(
  callbackUrl: string | null | undefined,
  config: HostRoutingConfig = hostRoutingConfig(),
  installUrl: string = env.BETTER_AUTH_URL
): Promise<string[]> {
  if (config.parent === null) return [];
  const install = new URL(installUrl);
  const origins = [install.origin];
  if (!callbackUrl) return origins;

  let target: URL;
  try {
    target = new URL(callbackUrl.trim());
  } catch {
    return origins;
  }
  // One install is all HTTPS or, in development, all HTTP, on one port.
  if (target.protocol !== install.protocol || target.port !== install.port) return origins;

  const host = classifyHost(target.host, config);
  if (host.kind !== 'subdomain') return origins;
  try {
    const orgId = await lookupSubdomainOrg(host.host, host.name);
    if (orgId !== null) origins.push(target.origin);
  } catch (error) {
    // The landing route rather than an error page: signing in still works,
    // it just does not return to the org host this time.
    logger.warn('Sign-in return host could not be checked; returning to the landing route', {
      host: host.host,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return origins;
}
