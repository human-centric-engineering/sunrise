import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { generateRequestId } from '@/lib/logging/context';
import { recordFailure } from '@/lib/errors/failure';
import { logger } from '@/lib/logging';
import { collapseDynamicSegments } from '@/lib/logging/redact-path';
import { acceptRequestId } from '@/lib/logging/request-id';
import {
  VISITOR_COOKIE_NAME,
  VISITOR_HEADER_NAME,
  isVisitorTrackingEnabled,
  isHttpAccessLogEnabled,
  issueVisitorId,
  verifyVisitorId,
  visitorCookieOptions,
} from '@/lib/logging/visitor-id';
import { setSecurityHeaders } from '@/lib/security/headers';
import { CROSS_ORIGIN_TOKEN_ROUTES } from '@/lib/security/cross-origin-token-routes';
import { applyRateLimit } from '@/lib/security/rate-limit-middleware';
import { classifySurface } from '@/lib/app/surface';
import { ADMIN_PATHNAME_HEADER } from '@/lib/auth/admin-tier';
import { appProtectedRoutes } from '@/lib/app/protected-routes';
import { registerAppTenantResolver } from '@/lib/app/tenant-resolver';
import { resolveAppFrameAncestors } from '@/lib/app/frame-ancestors';
import appFrameablePaths from '@/lib/app/frameable-paths.json';
import { frameablePrefixes } from '@/lib/security/frame-deny-source.cjs';
import { resolveTenantFromRequest, TENANT_HEADER_NAME } from '@/lib/tenancy/resolver';
import { AUTH_LANDING_ROUTE, AUTH_WELCOME_ROUTE, isAuthRoutePath } from '@/lib/auth-landing/route';
import { welcomeRedirectFor } from '@/lib/tenancy/onboarding';
import { isInviteOnly } from '@/lib/auth/signup-mode';
import { hostOnlySessionCookieClears } from '@/lib/auth/org-subdomain-session';
import { auth } from '@/lib/auth/config';
import { safeCallbackUrl } from '@/lib/security/sanitize';
import { signInReturnOrigins } from '@/lib/tenancy/sign-in-return';
import {
  HOST_KIND_HEADER_NAME,
  HostLookupError,
  isHostRoutingEnabled,
  normaliseHost,
  resolveHostOrg,
  type HostKind,
  type HostOrgAnswer,
  type ResolvedRequestOrg,
} from '@/lib/tenancy/host-routing';
import {
  HOST_NOT_FOUND_PATH,
  hostNotFoundApiResponse,
  hostUnavailableResponse,
  isApiPath,
  orgHostInstallOnly,
  orgHostLoginUrl,
} from '@/lib/tenancy/host-proxy';

// The fork's tenant resolver, registered once at module load — the
// `registerAppRateLimits` shape. Ships empty; a throw here aborts the proxy
// bundle, which is the right outcome for a scaffold that cannot register.
registerAppTenantResolver();

// The path prefixes a fork lets other sites frame (lib/app/frameable-paths.json,
// empty in vanilla Sunrise), validated by the same helper next.config.js uses to
// leave them out of its static DENY. Only these paths consult the fork's
// frame-ancestors resolver, so the two files cannot disagree about a page.
const FRAMEABLE_PREFIXES = frameablePrefixes(appFrameablePaths);

// The fork's frame-ancestors resolver, asked with the org the platform
// resolved as a second argument (§140 t-1138). Widened here rather than in the
// fork-owned scaffold, so a fork's one-argument resolver still compiles and
// merges; a fork that answers per org adds the parameter to its own.
const askFrameAncestors: (request: Request, context: ResolvedRequestOrg) => Promise<string[]> =
  resolveAppFrameAncestors;

/**
 * Next.js Proxy
 *
 * Runs before every request to:
 * 1. Generate/propagate request IDs for distributed tracing
 * 2. Check authentication and handle protected routes
 * 3. Add security headers to all responses
 *
 * Request IDs enable tracing user actions across:
 * - Client (browser logs)
 * - Server (API route logs)
 * - Database operations
 * - Error tracking systems
 *
 * Protected routes:
 * - /dashboard/*
 * - /settings/*
 * - /profile/*
 * - Any prefix a fork registers in `lib/app/protected-routes.ts`
 * - Any route in the (protected) route group
 *
 * Public routes:
 * - /login
 * - /signup
 * - /
 * - /api/auth/* (better-auth endpoints)
 */

/**
 * Core routes that require authentication.
 *
 * A fork adds its own authenticated top-level sections via the fork-owned
 * `appProtectedRoutes` (`lib/app/protected-routes.ts`) rather than editing this
 * literal. The two are merged below. Fork entries are normalised so a typo
 * can't silently open a gap: a trailing slash is stripped (`/projects/` still
 * matches the bare `/projects` index — see `matchesRoute`), and any entry
 * that isn't left as a non-empty `/`-prefixed path is dropped (in particular an
 * empty string — or a lone `/`, which normalises to empty — that would
 * otherwise match every path and lock the whole app behind the login redirect).
 */
const CORE_PROTECTED_ROUTES = ['/dashboard', '/settings', '/profile'];
const protectedRoutes = [
  ...CORE_PROTECTED_ROUTES,
  ...appProtectedRoutes
    .map((route) => route.replace(/\/+$/, ''))
    .filter((route) => route.startsWith('/')),
];

/**
 * Whether `pathname` is `route` or a path beneath it, matching on whole path
 * segments. A bare `startsWith` would also match a public sibling that merely
 * shares the letters — `/profiles` under `/profile`, `/settings-guide` under
 * `/settings` — and send its signed-out visitors to the login page (#758).
 */
function matchesRoute(pathname: string, route: string): boolean {
  return pathname === route || pathname.startsWith(`${route}/`);
}

/**
 * Check if a user is authenticated by looking for the better-auth session cookie
 */
function isAuthenticated(request: NextRequest): boolean {
  // better-auth uses 'better-auth.session_token' over HTTP
  // and '__Secure-better-auth.session_token' over HTTPS
  const sessionToken =
    request.cookies.get('better-auth.session_token') ||
    request.cookies.get('__Secure-better-auth.session_token');
  return !!sessionToken;
}

/**
 * Validate origin for state-changing requests (additional CSRF protection)
 *
 * Better-auth provides CSRF protection via tokens, but this adds defense-in-depth
 * by validating that the Origin header matches the host for state-changing requests.
 *
 * @param request - Incoming request
 * @returns Whether the origin is valid (or request is safe)
 */
function validateOrigin(request: NextRequest): boolean {
  // Only validate state-changing methods
  if (!['POST', 'PUT', 'DELETE', 'PATCH'].includes(request.method)) {
    return true;
  }

  if (CROSS_ORIGIN_TOKEN_ROUTES.some((route) => route.test(request.nextUrl.pathname))) {
    return true;
  }

  const origin = request.headers.get('origin');
  const host = request.headers.get('host');

  // No origin header = same-origin request or direct API call (allowed)
  if (!origin) return true;

  // Origin must match host
  try {
    const originUrl = new URL(origin);
    return originUrl.host === host;
  } catch {
    return false;
  }
}

export async function proxy(request: NextRequest): Promise<NextResponse | Response> {
  const { pathname } = request.nextUrl;

  // The ID a gateway or client sent, when it looks like one, so its logs and
  // ours join up; otherwise a new one. It goes on every line this request logs.
  const requestId = acceptRequestId(request.headers.get('x-request-id')) ?? generateRequestId();

  // Generate a per-request nonce for CSP inline script allowlisting.
  // Forwarded to layouts via x-nonce request header so server components
  // can add it to any inline <script> tags they render.
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');

  // ==========================================================================
  // Observability: durable anonymous visitor id
  // ==========================================================================
  // Resolve (or mint) a signed visitor id so server logs can correlate an
  // anonymous visitor's journey across requests, where `requestId` cannot.
  // The id is forwarded to server components via the `x-visitor-id` request
  // header (below) and folded into the log context by `getRequestContext`.
  // `visitorCookieValue` is non-null only when we minted a fresh id, so a
  // returning visitor with a valid cookie incurs no `Set-Cookie`.
  let visitorId: string | null = null;
  let visitorCookieValue: string | null = null;
  if (isVisitorTrackingEnabled()) {
    try {
      visitorId = await verifyVisitorId(request.cookies.get(VISITOR_COOKIE_NAME)?.value);
      if (!visitorId) {
        const issued = await issueVisitorId();
        visitorId = issued.id;
        visitorCookieValue = issued.cookieValue;
      }
    } catch (err) {
      // visitorId is observability-only and must never take the site down.
      // A signing failure (e.g. BETTER_AUTH_SECRET unavailable to the proxy
      // runtime) fails open to no tracking rather than 500-ing every request.
      visitorId = null;
      visitorCookieValue = null;
      logger.error('visitor-id resolution failed; continuing without it', {
        requestId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Set the freshly minted visitor cookie on whichever response we return
  // (passthrough, redirect, or block) so the journey starts on the first
  // request regardless of outcome. No-op for returning visitors.
  const setVisitorCookie = (response: NextResponse): NextResponse => {
    if (visitorCookieValue) {
      response.cookies.set(VISITOR_COOKIE_NAME, visitorCookieValue, visitorCookieOptions());
    }
    return response;
  };

  // Optional per-request access log (default off, behind LOG_HTTP_ACCESS).
  // Makes anonymous navigation visible server-side. The final response
  // status is not available to the proxy for passthrough requests, so the
  // line carries the request shape + correlation keys only. The path has its
  // id- and credential-shaped segments collapsed: a page like `/s/<token>`
  // would otherwise log a live credential on every visit (#685).
  if (isHttpAccessLogEnabled()) {
    logger.info('http_access', {
      requestId,
      visitorId: visitorId ?? undefined,
      method: request.method,
      path: collapseDynamicSegments(pathname),
    });
  }

  // ==========================================================================
  // Security: Origin validation (CSRF protection for state-changing requests)
  // ==========================================================================
  if (!validateOrigin(request)) {
    return setVisitorCookie(
      new NextResponse(
        JSON.stringify({
          success: false,
          error: {
            code: 'FORBIDDEN',
            message: 'Invalid request origin',
          },
        }),
        {
          status: 403,
          headers: {
            'Content-Type': 'application/json',
            'x-request-id': requestId,
          },
        }
      )
    );
  }

  // ==========================================================================
  // Tenancy: which org the host names (§140 t-1138)
  // ==========================================================================
  // An org subdomain sets the org; a host under the parent that names none is
  // a 404; a lookup that cannot be made is a 503, logged, and never falls back
  // to the session's org. Every other host is handled exactly as before, and
  // with ORG_SUBDOMAINS_PARENT unset nothing is read.
  let hostAnswer: HostOrgAnswer;
  try {
    hostAnswer = await resolveHostOrg(request.headers.get('host'));
  } catch (error) {
    const reference = recordFailure('Host lookup failed; answering 503', error, {
      requestId,
      meta: {
        host:
          error instanceof HostLookupError
            ? error.host
            : normaliseHost(request.headers.get('host')),
        reason: error instanceof HostLookupError ? error.reason : undefined,
      },
    });
    return setVisitorCookie(hostUnavailableResponse(pathname, requestId, reference));
  }

  if (hostAnswer.kind === 'unknown') {
    if (isApiPath(pathname)) return setVisitorCookie(hostNotFoundApiResponse(requestId));
    // The app's own not-found page, with a 404. The sole-writer headers are
    // set as on any other request, so nothing a client sent reaches it.
    const notFoundHeaders = new Headers(request.headers);
    notFoundHeaders.set('x-nonce', nonce);
    notFoundHeaders.set('x-request-id', requestId);
    notFoundHeaders.set('x-surface', classifySurface(pathname));
    notFoundHeaders.set(ADMIN_PATHNAME_HEADER, HOST_NOT_FOUND_PATH);
    notFoundHeaders.delete(VISITOR_HEADER_NAME);
    notFoundHeaders.delete(TENANT_HEADER_NAME);
    notFoundHeaders.delete(HOST_KIND_HEADER_NAME);
    const notFound = NextResponse.rewrite(new URL(HOST_NOT_FOUND_PATH, request.url), {
      request: { headers: notFoundHeaders },
    });
    notFound.headers.set('x-request-id', requestId);
    setSecurityHeaders(notFound, nonce, { frameAncestors: [] });
    return setVisitorCookie(notFound);
  }

  const orgHost = hostAnswer.kind === 'org' ? hostAnswer : null;
  const hostKind: HostKind = hostAnswer.kind === 'org' ? hostAnswer.hostKind : hostAnswer.kind;

  // The admin and sign-in live on the install host only.
  if (orgHost) {
    const elsewhere = orgHostInstallOnly(request, requestId);
    if (elsewhere) return setVisitorCookie(elsewhere);
  }

  // The org this request names before its session. On an org host the host's
  // answer is final and the fork's resolver is not asked: two answers that
  // could disagree would be a second way for the session's org to leak in.
  // Anywhere else, the fork's resolver (§106), as before.
  const namedOrgId = orgHost
    ? orgHost.orgId
    : resolveTenantFromRequest(request, (error) => {
        logger.error(
          'Tenant resolver threw; treating as no answer and stripping the org header',
          error,
          {
            hint: 'lib/app/tenant-resolver.ts registered a resolver that throws on this request. Every request it throws on falls back to the session’s org.',
          }
        );
      });

  // ==========================================================================
  // Security: Rate limiting via central policy table
  // ==========================================================================
  // The policy table at `lib/security/rate-limit-policy.ts` declares which
  // tier + key strategy applies to which path. The dispatcher resolves the
  // matching rule, builds a token, calls the limiter, and returns a 429
  // response if the cap is exceeded. Anonymous, no-rule, and bypass paths
  // return null and we fall through.
  const rateLimitResponse = await applyRateLimit(request, namedOrgId);
  if (rateLimitResponse) {
    // Re-wrap so the request ID propagates to the client alongside the
    // standard rate-limit envelope and headers from `createRateLimitResponse`.
    return setVisitorCookie(
      new NextResponse(rateLimitResponse.body, {
        status: rateLimitResponse.status,
        headers: {
          ...Object.fromEntries(rateLimitResponse.headers),
          'x-request-id': requestId,
        },
      })
    );
  }

  // ==========================================================================
  // Authentication: Check protected/auth routes
  // ==========================================================================
  const authenticated = isAuthenticated(request);

  // Check if the current route is protected
  const isProtectedRoute = protectedRoutes.some((route) => matchesRoute(pathname, route));

  // Check if the current route is an auth page
  // (AUTH_ROUTES in lib/auth-landing/route.ts, shared with the welcome route's
  // load-time check). Authenticated users are redirected away from these.
  const isAuthRoute = isAuthRoutePath(pathname);

  // A POST that reaches a page is a form pressed before React attached (t-998).
  // 303 turns it into a GET: a 307 would re-send the body, password included, to
  // each hop, and end on /api/auth/clear-session, which answers GET only.
  const pageRedirectStatus = request.method === 'POST' ? 303 : 307;

  // Redirect unauthenticated users away from protected routes
  if (isProtectedRoute && !authenticated) {
    // On an org host, straight to the install host's login, returning here.
    const loginUrl = orgHost ? orgHostLoginUrl(request) : new URL('/login', request.url);
    if (!orgHost) loginUrl.searchParams.set('callbackUrl', pathname);
    const redirectResponse = NextResponse.redirect(loginUrl, pageRedirectStatus);
    redirectResponse.headers.set('x-request-id', requestId);
    return setVisitorCookie(redirectResponse);
  }

  // Redirect authenticated users away from auth pages: to the landing route,
  // or back to the org host a sign-in started on (§140 t-1139). A member
  // already signed in reaches the install host's /login from an org host's
  // sign-in pages (accept-invite included) with that host as `callbackUrl`.
  if (isAuthRoute && authenticated) {
    const redirectResponse = NextResponse.redirect(
      await authenticatedAuthPageTarget(request, orgHost !== null),
      pageRedirectStatus
    );
    redirectResponse.headers.set('x-request-id', requestId);
    setVisitorCookie(redirectResponse);
    // A lone pre-switch copy goes here too, or a member holding only that
    // would be sent to the org host, refused there, and sent back for ever.
    clearHostOnlySessionCookies(request, redirectResponse);
    return redirectResponse;
  }

  // Hide the signup page when the deployment only creates accounts by invitation,
  // so the UI matches the API. This is presentation only — the door itself is shut
  // in lib/auth/config.ts, because POST /api/auth/sign-up/email is reachable
  // whatever the UI renders. Marketing CTAs that still point at /signup land on
  // /login rather than a form that cannot succeed.
  if (matchesRoute(pathname, '/signup') && isInviteOnly()) {
    const redirectResponse = NextResponse.redirect(
      new URL('/login', request.url),
      pageRedirectStatus
    );
    redirectResponse.headers.set('x-request-id', requestId);
    return setVisitorCookie(redirectResponse);
  }

  // ==========================================================================
  // Response: Add security headers and request ID
  // ==========================================================================

  // Forward nonce to server components via request header so layouts can
  // add it to inline <script> tags (e.g. theme detection script in root layout).
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);

  // The same id the response carries. Without this a request that arrived with
  // none reached the server with none, and each logger made up its own.
  requestHeaders.set('x-request-id', requestId);

  // Classify the rendering surface so the root layout can theme the first paint —
  // it sets `<html data-surface>` from this header. Kept correct across client-side
  // navigation by `<SurfaceSync>`, which re-derives it from the pathname (the root
  // <html> doesn't re-render on App Router nav). See lib/app/surface.ts.
  requestHeaders.set('x-surface', classifySurface(pathname));

  // The pathname, for the admin layout's tier check (§111 t-810): a layout is
  // not handed one, and it must know whether the page it wraps is org-tier.
  // `set` overwrites, so the proxy is the sole writer — a client cannot name
  // an org-tier path for a platform page. A layout that finds no header
  // treats the page as the platform's.
  requestHeaders.set(ADMIN_PATHNAME_HEADER, pathname);

  // Forward the verified visitor id to server components. The proxy is the
  // sole writer of this header: set it from the verified/minted id, or
  // strip any client-supplied value so a visitor can't spoof another's id.
  if (visitorId) {
    requestHeaders.set(VISITOR_HEADER_NAME, visitorId);
  } else {
    requestHeaders.delete(VISITOR_HEADER_NAME);
  }

  // The org this request names (an org host's, else the fork resolver's,
  // §106) — the same sole-writer shape as the visitor id, and the `else` is
  // the security property: with no answer, any inbound copy is stripped so a
  // client cannot pick its org by header. Off an org host the guard trusts
  // this header for WHICH org only because of that, and still verifies
  // membership; on an org host the server derives the org from `Host` itself
  // (`requestOrg()`), so a path this proxy never sees is no gap. Sunrise
  // ships no resolver; off an org host the header is absent on every request
  // until a fork registers one in lib/app/tenant-resolver.ts.
  if (namedOrgId) {
    requestHeaders.set(TENANT_HEADER_NAME, namedOrgId);
  } else {
    requestHeaders.delete(TENANT_HEADER_NAME);
  }
  // A hint for logging and rendering; nothing decides access from it.
  requestHeaders.set(HOST_KIND_HEADER_NAME, hostKind);

  // An OWNER or ADMIN of an org whose onboarding is unfinished, reaching the
  // landing route with a GET, goes to the app's welcome route instead (§134
  // t-1063). The usual doors into the app (login, OAuth, signup, invitations,
  // the brand link) land on that one route; a sign-in that returns to a deep
  // link (`callbackUrl`) does not, and is not redirected. With no
  // welcome route set in lib/app/welcome.ts nothing is read.
  if (AUTH_WELCOME_ROUTE !== null && authenticated) {
    const welcome = await welcomeRedirectFor(request, namedOrgId);
    if (welcome) {
      const redirectResponse = NextResponse.redirect(
        new URL(welcome, request.url),
        pageRedirectStatus
      );
      redirectResponse.headers.set('x-request-id', requestId);
      return setVisitorCookie(redirectResponse);
    }
  }

  // The sites allowed to frame this response, from the fork's
  // lib/app/frame-ancestors.ts (#887), asked only for a path under a listed
  // frameable prefix. Anywhere else, and whenever it answers [] or throws, the
  // response keeps `frame-ancestors 'none'` and DENY.
  let frameAncestors: string[] = [];
  try {
    if (FRAMEABLE_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
      frameAncestors = await askFrameAncestors(request, { orgId: namedOrgId, hostKind });
    }
  } catch (error) {
    logger.error('Frame-ancestors resolver threw; refusing framing for this request', error, {
      hint: 'lib/app/frame-ancestors.ts threw on this request. The page is sent with DENY and cannot be framed until it answers.',
    });
  }

  const response = NextResponse.next({
    request: { headers: requestHeaders },
  });

  // Add request ID to response headers for tracing
  // This allows clients to:
  // 1. See the request ID in DevTools Network tab
  // 2. Include it in subsequent requests for correlation
  // 3. Use it when reporting errors or issues
  response.headers.set('x-request-id', requestId);

  // Set all security headers (CSP, X-Frame-Options, etc.)
  // Nonce is included in script-src so Next.js hydration scripts are allowed.
  // NOTE: X-XSS-Protection is intentionally NOT set (deprecated, can cause issues)
  setSecurityHeaders(response, nonce, { frameAncestors });

  setVisitorCookie(response);
  clearHostOnlySessionCookies(request, response);

  return response;
}

/**
 * With org subdomains on, the session cookie is on the parent domain. A
 * host-only copy of the same name from before the switch is deleted on every
 * request that reaches the app carrying one (a session read, a sign-out), so
 * the two cannot name different sessions (§140 t-1139). Call it after the
 * visitor cookie: setting a cookie through `response.cookies` rewrites the
 * Set-Cookie header and would drop these.
 *
 * Safe on an install served from the bare parent too: browsers keep a
 * host-only cookie and a `Domain` cookie of the same name apart there, and a
 * deletion without `Domain` removes only the host-only one (checked in
 * Chromium, t-1139).
 */
function clearHostOnlySessionCookies(request: NextRequest, response: NextResponse): void {
  if (!isHostRoutingEnabled()) return;
  const names = request.cookies.getAll().map((cookie) => cookie.name);
  for (const clear of hostOnlySessionCookieClears(names)) {
    response.headers.append('Set-Cookie', clear);
  }
}

/**
 * Where a signed-in visitor to a sign-in page goes: the org host its
 * `callbackUrl` names when that is a live org subdomain (the check the login
 * page makes, `signInReturnOrigins()`), else the landing route as before. Only
 * with org subdomains on and on a host that is not an org's own; a
 * root-relative `callbackUrl` still goes to the landing route, as it always has.
 */
async function authenticatedAuthPageTarget(request: NextRequest, onOrgHost: boolean): Promise<URL> {
  const landing = new URL(AUTH_LANDING_ROUTE, request.url);
  const asked = request.nextUrl.searchParams.get('callbackUrl');
  if (!asked || onOrgHost || !isHostRoutingEnabled()) return landing;
  const target = safeCallbackUrl(asked, '/', await signInReturnOrigins(asked));
  if (target.startsWith('/')) return landing;
  // The cookie alone says nothing: a revoked or expired session still sends
  // one. Sent back to the org host, such a visitor would be refused there and
  // sent here again, for ever. So only a session that reads back goes; any
  // other visitor takes the landing route, whose clearInvalidSession() ends
  // it, as before.
  try {
    // No refresh: a refreshed cookie could not reach the browser on this
    // redirect, leaving the database expiry ahead of the cookie's.
    const session = await auth.api.getSession({
      headers: request.headers,
      query: { disableRefresh: true },
    });
    return session?.user ? new URL(target) : landing;
  } catch (error) {
    logger.warn('Could not read the session for a sign-in return; using the landing route', {
      error: error instanceof Error ? error.message : String(error),
    });
    return landing;
  }
}

/**
 * Configure which routes the proxy runs on
 *
 * Match all routes except:
 * - /_next/* (Next.js internals)
 * - /static/* (static files)
 * - Favicon, images, etc.
 *
 * NOTE: /api/auth/* is no longer excluded. Custom auth routes
 * (send-verification-email, accept-invite, clear-session) need
 * security headers and request ID tracking from the proxy.
 * better-auth's catch-all handler works fine with the proxy
 * since it just adds headers via NextResponse.next().
 */
export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - public files (images, etc.)
     */
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
    /*
     * Every admin path, image-like or not (§111 t-810). The admin layout trusts
     * `x-sunrise-pathname` only because the proxy overwrites it, so a page the
     * pattern above skips — a dynamic segment ending `.png` — must not reach
     * the layout carrying a client's copy.
     */
    '/admin/:path*',
    /*
     * Every API path, image-like or not (§140 t-1138), so an org host's 404s
     * for the admin and sign-in APIs hold whatever a path ends in. Not for
     * safety: the server derives the host's org from `Host` itself.
     */
    '/api/:path*',
  ],
};
