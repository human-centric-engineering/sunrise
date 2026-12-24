/**
 * What the proxy answers on an org host before anything renders (§140
 * t-1138): the redirects that keep the admin and sign-in on the install host,
 * the 404s for the APIs that are not here, and the 404 and 503 for a host
 * that names no org or could not be checked.
 *
 * The binding table is `.context/tenancy/domains.md`, "Admin only on the
 * install host". Pages redirect, so a person who follows an admin or sign-in
 * link on an org host lands on the install host rather than an error; APIs
 * answer 404, so a client is told plainly the endpoint is not here and no
 * redirect carries its credential to another host.
 *
 * Pure functions of the request, so `proxy.ts` stays a sequence of steps and
 * each rule has its own test.
 */

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

import { AUTH_ROUTES } from '@/lib/auth-landing/route';
import { env } from '@/lib/env';
import { normalizeRootRelativePath } from '@/lib/security/sanitize';
import { HOST_LOOKUP_RETRY_AFTER_SECONDS, normaliseHost } from '@/lib/tenancy/host-routing';

/** How long a client should wait before asking again after a 503. */
export const HOST_RETRY_AFTER_SECONDS = HOST_LOOKUP_RETRY_AFTER_SECONDS;

/**
 * The path an unknown host's page request is rewritten to: a real route
 * (`app/sunrise-host-not-found/page.tsx`) that calls `notFound()`, so the
 * app's own not-found page renders it with a 404. A static route, so a fork's
 * root catch-all (`[...slug]`) cannot match it instead.
 */
export const HOST_NOT_FOUND_PATH = '/sunrise-host-not-found';

/** The sign-in pages, which live on the install host only. */
export const ORG_HOST_AUTH_PAGES: readonly string[] = [
  ...AUTH_ROUTES,
  '/verify-email',
  '/accept-invite',
];

/**
 * The better-auth endpoints that sign someone in or start doing so, refused on
 * an org host: sign-in, sign-up, OAuth start and callback, and the reset,
 * verification and invitation steps the sign-in pages drive. Reading the
 * session and signing out are served, as is everything else under
 * `/api/auth` (an account's own settings).
 */
export const ORG_HOST_REFUSED_AUTH_APIS: readonly string[] = [
  '/api/auth/sign-in',
  '/api/auth/sign-up',
  '/api/auth/callback',
  '/api/auth/oauth2',
  '/api/auth/link-social',
  '/api/auth/magic-link',
  '/api/auth/forget-password',
  '/api/auth/request-password-reset',
  '/api/auth/reset-password',
  '/api/auth/verify-email',
  '/api/auth/send-verification-email',
  '/api/auth/accept-invite',
];

/** `pathname` is `route` or beneath it, on whole segments. */
function under(pathname: string, route: string): boolean {
  return pathname === route || pathname.startsWith(`${route}/`);
}

/** Whether a path is an API path, answered with the JSON envelope. */
export function isApiPath(pathname: string): boolean {
  return under(pathname, '/api');
}

function jsonError(
  status: number,
  code: string,
  message: string,
  requestId: string,
  reference?: string
): NextResponse {
  return NextResponse.json(
    { success: false, error: { code, message, ...(reference && { reference }) } },
    { status, headers: { 'x-request-id': requestId } }
  );
}

/** The install host's origin, where the admin and sign-in live. */
export function installOrigin(): string {
  return new URL(env.BETTER_AUTH_URL).origin;
}

/**
 * The org host's own origin, for a `callbackUrl` back to it. The scheme is
 * the install's (one install is all HTTPS or, in development, all HTTP); the
 * host is the request's `Host`, which the caller has already resolved to a
 * live org subdomain. Rebuilt from its normalised name and a numeric port
 * only, never copied: a raw `Host` such as `acme.example.com:1@evil.test`
 * normalises to the org's name, and copied whole it would make a URL whose
 * host is `evil.test`.
 */
export function orgHostOrigin(request: NextRequest): string {
  const protocol = new URL(env.BETTER_AUTH_URL).protocol;
  const raw = request.headers.get('host') ?? '';
  const name = normaliseHost(raw) ?? '';
  const port = /^[^:]+:(\d{1,5})$/.exec(raw.trim())?.[1];
  return `${protocol}//${name}${port ? `:${port}` : ''}`;
}

/**
 * Where a sign-in started on an org host should return to: the `callbackUrl`
 * it carried when that is a root-relative path, on this host; else this
 * host's root. Never another host.
 */
function callbackOnOrgHost(request: NextRequest): string {
  const asked = request.nextUrl.searchParams.get('callbackUrl');
  const path = (asked && normalizeRootRelativePath(asked)) || '/';
  return `${orgHostOrigin(request)}${path}`;
}

/**
 * The sign-in page on the install host, returning to `callbackUrl` on the org
 * host. Every other query parameter (a reset or invitation token) is kept.
 */
function signInOnInstallHost(request: NextRequest, pathname: string, callbackUrl: string): URL {
  const target = new URL(pathname, installOrigin());
  request.nextUrl.searchParams.forEach((value, key) => target.searchParams.append(key, value));
  target.searchParams.set('callbackUrl', callbackUrl);
  return target;
}

/**
 * The proxy's answer for a path that is not served on an org host, or `null`
 * for one that is:
 *
 * - `/admin/**` → 308 (303 for a POST) to the same path and query on the
 *   install host.
 * - The sign-in pages → the same, with `callbackUrl` back here.
 * - `/api/v1/admin/**` and the sign-in APIs → 404 in the JSON envelope.
 */
export function orgHostInstallOnly(request: NextRequest, requestId: string): NextResponse | null {
  const { pathname, search } = request.nextUrl;
  // A POST that reaches a page is a form pressed before React attached
  // (t-998): 303 turns it into a GET, where a 308 would send the body,
  // password included, on to the install host.
  const pageRedirect = request.method === 'POST' ? 303 : 308;

  if (under(pathname, '/admin')) {
    const response = NextResponse.redirect(
      new URL(`${pathname}${search}`, installOrigin()),
      pageRedirect
    );
    response.headers.set('x-request-id', requestId);
    return response;
  }

  if (ORG_HOST_AUTH_PAGES.some((route) => under(pathname, route))) {
    const target = signInOnInstallHost(request, pathname, callbackOnOrgHost(request));
    const response = NextResponse.redirect(target, pageRedirect);
    response.headers.set('x-request-id', requestId);
    return response;
  }

  if (
    under(pathname, '/api/v1/admin') ||
    ORG_HOST_REFUSED_AUTH_APIS.some((route) => under(pathname, route))
  ) {
    return jsonError(404, 'NOT_FOUND', 'Not found', requestId);
  }

  return null;
}

/**
 * The login page on the install host for a signed-out visitor to a protected
 * page on an org host, returning to that page here. One hop rather than two:
 * the org host's own `/login` would only redirect again.
 */
export function orgHostLoginUrl(request: NextRequest): URL {
  const { pathname, search } = request.nextUrl;
  return signInOnInstallHost(request, '/login', `${orgHostOrigin(request)}${pathname}${search}`);
}

/** An API request on a host that names no org: a 404 in the JSON envelope. */
export function hostNotFoundApiResponse(requestId: string): NextResponse {
  return jsonError(404, 'NOT_FOUND', 'Not found', requestId);
}

/**
 * The lookup could not be made: 503 with `Retry-After`, JSON for an API path
 * and a line of text for a page. Never the install's pages, never the
 * session's org. `reference` is what the failed lookup was logged under.
 */
export function hostUnavailableResponse(
  pathname: string,
  requestId: string,
  reference?: string
): NextResponse {
  const message = 'This address could not be checked just now. Try again in a few seconds.';
  const response = isApiPath(pathname)
    ? jsonError(503, 'HOST_UNAVAILABLE', message, requestId, reference)
    : new NextResponse(reference ? `${message} Reference: ${reference}` : message, {
        status: 503,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'x-request-id': requestId },
      });
  response.headers.set('retry-after', String(HOST_RETRY_AFTER_SECONDS));
  response.headers.set('cache-control', 'no-store');
  return response;
}
