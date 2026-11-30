/**
 * One session across the install host and every org subdomain (§140 t-1139).
 *
 * The owner ruling is that a member signs in once, on the install host. So
 * with org subdomains on, the session cookie is set on the parent domain, and
 * better-auth trusts the org hosts' origins for the endpoints served there
 * (session read, sign-out, an account's own settings). Sign-in itself stays
 * on the install host: the proxy answers 404 for the sign-in APIs on an org
 * host (`lib/tenancy/host-proxy.ts`), so a wildcard trusted origin does not
 * open a second way to sign in. The binding spec is
 * `.context/tenancy/domains.md`, "Sign in once".
 *
 * With `ORG_SUBDOMAINS_PARENT` unset, or at `TENANCY_MODE=single`, nothing
 * here changes a cookie or an origin.
 */

import { env } from '@/lib/env';
import { hostRoutingConfig, type HostRoutingConfig } from '@/lib/tenancy/host-routing';

/** The better-auth options this module decides. Both absent when subdomains are off. */
export interface OrgSubdomainAuthOptions {
  crossSubDomainCookies?: { enabled: true; domain: string };
  trustedOrigins?: string[];
}

/**
 * better-auth's cookie and trusted-origin options for org subdomains.
 *
 * The trusted origin has the install's scheme and port, so a development
 * install on `http://app.sunrise.localhost:3000` trusts
 * `http://*.sunrise.localhost:3000`.
 * Trusting every host under the parent is safe only because the parent is
 * dedicated to the install (see the anti-patterns in the spec).
 */
export function orgSubdomainAuthOptions(
  config: HostRoutingConfig = hostRoutingConfig(),
  installUrl: string = env.BETTER_AUTH_URL
): OrgSubdomainAuthOptions {
  if (config.parent === null) return {};
  const install = new URL(installUrl);
  const port = install.port ? `:${install.port}` : '';
  return {
    crossSubDomainCookies: { enabled: true, domain: config.parent },
    trustedOrigins: [`${install.protocol}//*.${config.parent}${port}`],
  };
}

/** The cookies better-auth sets, with or without the `__Secure-` prefix. */
const BETTER_AUTH_COOKIE = /^(?:__Secure-)?better-auth\.[A-Za-z0-9_.-]+$/;

/** The better-auth cookies Sunrise clears when it ends a session itself. */
const SESSION_COOKIES = [
  'session_token',
  'session_data',
  'dont_remember',
  'account_data',
  'csrf_token',
  'state',
] as const;

/**
 * `Set-Cookie` values that delete the parent-domain copy of each better-auth
 * cookie, for the routes that end a session themselves rather than through
 * better-auth's sign-out (`/api/auth/clear-session`, account deletion).
 * Those routes delete the host-only copies through `cookies()`. With org
 * subdomains on, the session lives on `Domain=<parent>`, which a deletion
 * without that `Domain` does not touch, so the session would survive and
 * clear-session would loop. Empty when subdomains are off.
 *
 * Covers the fixed session cookies and every better-auth cookie the request
 * carries (`cookieHeader`), so a cookie cache better-auth split into
 * `session_data.0`, `.1` goes too.
 *
 * Appended to the response as raw headers: `cookies()` keeps one entry per
 * name, so it cannot carry both copies' deletions.
 */
export function parentSessionCookieClears(
  cookieHeader: string | null,
  config: HostRoutingConfig = hostRoutingConfig()
): string[] {
  if (config.parent === null) return [];
  const names = new Set<string>(
    SESSION_COOKIES.flatMap((cookie) => [`better-auth.${cookie}`, `__Secure-better-auth.${cookie}`])
  );
  for (const name of cookieNamesOf(cookieHeader)) {
    if (BETTER_AUTH_COOKIE.test(name)) names.add(name);
  }
  return [...names].map((name) => {
    const secure = name.startsWith('__Secure-') ? '; Secure' : '';
    return `${name}=; Domain=${config.parent}; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`;
  });
}

/** The cookie names in a `Cookie` request header. */
function cookieNamesOf(cookieHeader: string | null): string[] {
  if (!cookieHeader) return [];
  return cookieHeader
    .split(';')
    .map((pair) => pair.split('=')[0].trim())
    .filter(Boolean);
}

/**
 * `Set-Cookie` values that delete the host-only copy of each better-auth
 * cookie the request carries.
 *
 * Turning org subdomains on moves the session cookie from host-only to
 * `Domain=<parent>` under the same name, so a browser signed in before the
 * switch holds both, sends both, and the two can name different sessions.
 * A `Set-Cookie` with no `Domain` matches only the host-only copy, so this
 * leaves the parent's copy alone. The browser does not say which copy it
 * sent, so every better-auth cookie the request names is cleared. Someone
 * whose only session is a host-only copy from before the switch is signed
 * out once, and signs in again onto the parent.
 *
 * `Secure` is set on a `__Secure-` name, without which the browser ignores
 * the deletion.
 */
export function hostOnlySessionCookieClears(cookieNames: Iterable<string>): string[] {
  const clears: string[] = [];
  for (const name of new Set(cookieNames)) {
    if (!BETTER_AUTH_COOKIE.test(name)) continue;
    const secure = name.startsWith('__Secure-') ? '; Secure' : '';
    clears.push(`${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`);
  }
  return clears;
}
