/**
 * Unit Test: Proxy (Next.js project-root proxy.ts)
 *
 * Tests the proxy function that runs before every matched request:
 * - Origin validation (CSRF protection for state-changing methods)
 * - Rate limiting (delegated to applyRateLimit; this file mocks the dispatcher
 *   and asserts the integration — the dispatcher itself has its own tests at
 *   tests/unit/lib/security/rate-limit-middleware.test.ts)
 * - Authentication via better-auth session cookies
 * - Protected route redirects + auth route redirects
 * - Request ID generation + propagation
 * - CSP nonce generation + forwarding via x-nonce header
 * - Security headers
 *
 * Rate-limit enforcement moved into the policy table + dispatcher pattern
 * in commit c0a1b5cb. This test file mocks `applyRateLimit` so the proxy
 * wiring is exercised in isolation — drive its return value per test.
 *
 * @see proxy.ts
 * @see lib/security/rate-limit-middleware.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { proxy, config } from '@/proxy';

vi.mock('@/lib/logging/context', () => ({
  generateRequestId: vi.fn(() => 'test-request-id-123'),
}));

vi.mock('@/lib/security/headers', () => ({
  setSecurityHeaders: vi.fn(),
}));

// Rate-limit dispatcher — the unit under integration here. The dispatcher's
// own behaviour (policy lookup, key resolution, limiter check, 429 shape) is
// covered in rate-limit-middleware.test.ts; here we drive its return value
// per test to verify the proxy's wiring (request-ID propagation on 429,
// pass-through on null).
vi.mock('@/lib/security/rate-limit-middleware', () => ({
  applyRateLimit: vi.fn(async () => null),
}));

// Fork-owned protected-route registry (#378). Simulate a fork that registered
// `/projects` (clean), `/reports/` (trailing slash, to exercise normalisation),
// and a malformed empty-string entry — covering the merge with the core
// prefixes, the trailing-slash strip, and the empty-string guard in `proxy.ts`.
// `proxy.ts` reads this at module load, so the mock must be hoisted above the
// `@/proxy` import (vi.mock is hoisted regardless of source position).
vi.mock('@/lib/app/protected-routes', () => ({
  appProtectedRoutes: ['/projects', '/reports/', ''],
}));

// Fork-owned frame-ancestors resolver (#887). Ships answering [] for every
// request; the "Frame-ancestors seam" block below drives it per test.
vi.mock('@/lib/app/frame-ancestors', () => ({
  resolveAppFrameAncestors: vi.fn(async () => []),
}));
// …and lists `/embed/` as framable, so only paths under it consult the resolver.
vi.mock('@/lib/app/frameable-paths.json', () => ({ default: ['/embed/'] }));

// Signup mode (#463). Default `open` so every other test in this file sees the
// template's default behaviour; the invite_only block below drives it true.
vi.mock('@/lib/auth/signup-mode', () => ({
  isInviteOnly: vi.fn(() => false),
}));

import { applyRateLimit } from '@/lib/security/rate-limit-middleware';
import { AUTH_LANDING_ROUTE } from '@/lib/auth-landing/route';
import { isInviteOnly } from '@/lib/auth/signup-mode';
import { resolveAppFrameAncestors } from '@/lib/app/frame-ancestors';
import { logger } from '@/lib/logging';
import { signVisitorId, verifyVisitorId, VISITOR_COOKIE_NAME } from '@/lib/logging/visitor-id';
import * as visitorIdModule from '@/lib/logging/visitor-id';
import {
  __resetTenantResolverForTests,
  hasTenantResolver,
  registerTenantResolver,
} from '@/lib/tenancy/resolver';

function createMockRequest(
  pathname: string,
  options: {
    cookies?: Record<string, string>;
    method?: string;
    headers?: Record<string, string>;
  } = {}
): NextRequest {
  const url = `http://localhost:3000${pathname}`;
  const { cookies = {}, method = 'GET', headers = {} } = options;

  const request = {
    nextUrl: new URL(url),
    url,
    method,
    headers: new Map(Object.entries(headers)),
    cookies: {
      get: (name: string) => {
        return cookies[name] ? { name, value: cookies[name] } : undefined;
      },
    },
  } as unknown as NextRequest;

  return request;
}

describe('proxy (project root)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default — dispatcher allows the request through. Specific tests
    // override this to drive the 429 branch.
    vi.mocked(applyRateLimit).mockResolvedValue(null);
  });

  describe('isAuthenticated — HTTP cookie (better-auth.session_token)', () => {
    it('proceeds to the protected route when the HTTP cookie is present', async () => {
      const request = createMockRequest('/dashboard', {
        cookies: { 'better-auth.session_token': 'valid-session-token' },
      });

      const response = await proxy(request);

      expect(response.status).toBe(200);
      expect(response.headers.get('x-request-id')).toBe('test-request-id-123');
    });
  });

  describe('isAuthenticated — HTTPS cookie (__Secure-better-auth.session_token)', () => {
    it('proceeds to the protected route when the HTTPS cookie is present', async () => {
      const request = createMockRequest('/dashboard', {
        cookies: { '__Secure-better-auth.session_token': 'valid-secure-session-token' },
      });

      const response = await proxy(request);

      expect(response.status).toBe(200);
      expect(response.headers.get('x-request-id')).toBe('test-request-id-123');
    });

    it('allows access to /settings with the HTTPS cookie', async () => {
      const request = createMockRequest('/settings', {
        cookies: { '__Secure-better-auth.session_token': 'valid-secure-session-token' },
      });

      const response = await proxy(request);

      expect(response.status).toBe(200);
    });

    it('allows access to /profile with the HTTPS cookie', async () => {
      const request = createMockRequest('/profile', {
        cookies: { '__Secure-better-auth.session_token': 'valid-secure-session-token' },
      });

      const response = await proxy(request);

      expect(response.status).toBe(200);
    });
  });

  describe('isAuthenticated — both cookie variants present', () => {
    it('authenticates when both HTTP and HTTPS cookies are present', async () => {
      const request = createMockRequest('/dashboard', {
        cookies: {
          'better-auth.session_token': 'http-token',
          '__Secure-better-auth.session_token': 'https-token',
        },
      });

      const response = await proxy(request);

      expect(response.status).toBe(200);
    });
  });

  describe('a form pressed before the page loaded (t-998)', () => {
    const SESSION = { 'better-auth.session_token': 'stale-or-valid' };

    it('answers a POST to a protected page with 303, so the browser drops the body', async () => {
      const response = await proxy(createMockRequest('/settings', { method: 'POST' }));

      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toContain('/login');
    });

    it('answers a POST to an auth page with 303 when a session cookie is present', async () => {
      const response = await proxy(
        createMockRequest('/login', { method: 'POST', cookies: SESSION })
      );

      expect(response.status).toBe(303);
    });

    it('answers a POST to /signup with 303 on an invite-only deployment', async () => {
      vi.mocked(isInviteOnly).mockReturnValueOnce(true);

      const response = await proxy(createMockRequest('/signup', { method: 'POST' }));

      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toContain('/login');
    });

    it('keeps 307 for a GET, whose redirect has no body to drop', async () => {
      const response = await proxy(createMockRequest('/login', { cookies: SESSION }));

      expect(response.status).toBe(307);
    });
  });

  describe('Protected routes — unauthenticated', () => {
    it('redirects to /login when accessing /dashboard without a session', async () => {
      const request = createMockRequest('/dashboard', { cookies: {} });

      const response = await proxy(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('location');
      expect(location).toContain('/login');
      expect(location).toContain('callbackUrl=%2Fdashboard');
      expect(response.headers.get('x-request-id')).toBe('test-request-id-123');
    });

    it('redirects to /login when accessing /settings without a session', async () => {
      const request = createMockRequest('/settings', { cookies: {} });

      const response = await proxy(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('location');
      expect(location).toContain('/login');
      expect(location).toContain('callbackUrl=%2Fsettings');
    });

    it('redirects to /login when accessing /profile without a session', async () => {
      const request = createMockRequest('/profile', { cookies: {} });

      const response = await proxy(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('location');
      expect(location).toContain('/login');
    });
  });

  describe('Route matching — whole path segments (#758)', () => {
    // A public page that only shares a protected route's leading letters is a
    // different section. Each of these was sent to /login before #758.
    it.each(['/profiles', '/settings-guide', '/dashboards', '/projectsroadmap'])(
      'leaves the public sibling %s reachable without a session',
      async (path) => {
        const response = await proxy(createMockRequest(path, { cookies: {} }));

        expect(response.status).toBe(200);
        expect(response.headers.get('location')).toBeNull();
      }
    );

    it('still protects a path beneath a core route', async () => {
      const response = await proxy(createMockRequest('/settings/security', { cookies: {} }));

      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toContain('/login');
    });

    it('leaves a signed-in visitor on a page that only shares an auth route prefix', async () => {
      const response = await proxy(
        createMockRequest('/login-help', {
          cookies: { 'better-auth.session_token': 'valid-token' },
        })
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('location')).toBeNull();
    });
  });

  describe('Protected routes — fork-registered prefixes (#378)', () => {
    it('redirects a fork-registered prefix (/projects) to /login without a session', async () => {
      const request = createMockRequest('/projects', { cookies: {} });

      const response = await proxy(request);

      expect(response.status).toBe(307);
      const location = response.headers.get('location');
      expect(location).toContain('/login');
      expect(location).toContain('callbackUrl=%2Fprojects');
    });

    it('protects nested paths under a fork-registered prefix', async () => {
      const request = createMockRequest('/projects/proj-42/tasks', { cookies: {} });

      const response = await proxy(request);

      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toContain('/login');
    });

    it('allows an authenticated user through a fork-registered prefix', async () => {
      const request = createMockRequest('/projects', {
        cookies: { 'better-auth.session_token': 'valid-token' },
      });

      const response = await proxy(request);

      expect(response.status).toBe(200);
    });

    it('normalises a trailing slash so the bare index of a registered prefix is protected', async () => {
      // The fork registered `/reports/` (trailing slash). Without normalisation
      // `'/reports'.startsWith('/reports/')` is false, so the section's landing
      // page would leak to signed-out visitors while nested paths stayed
      // protected. The proxy strips the trailing slash so the bare index is
      // covered too.
      const request = createMockRequest('/reports', { cookies: {} });

      const response = await proxy(request);

      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toContain('/login');
    });

    it('drops a malformed empty-string entry so it is not treated as a catch-all', async () => {
      // The mocked app list includes `''`; if it were not filtered, `''` would
      // match every path and redirect an unauthenticated public request to
      // /login. The public root must stay reachable.
      const request = createMockRequest('/', { cookies: {} });

      const response = await proxy(request);

      expect(response.status).toBe(200);
      expect(response.headers.get('location')).toBeNull();
    });
  });

  /**
   * The pathname of a redirect Location, compared exactly rather than with
   * `toContain`.
   *
   * `toContain('/dashboard')` on a full URL was always weak — it matches a query
   * string or a substring of a longer path — and it degrades to *meaningless*
   * for a fork whose landing route is `/`, since every URL contains a slash.
   */
  function landingPathOf(response: Response): string {
    const location = response.headers.get('location');
    expect(location).not.toBeNull();
    return new URL(location!).pathname;
  }

  describe('Auth routes — authenticated users', () => {
    it('sends an authenticated visitor on /login to the landing route', async () => {
      const request = createMockRequest('/login', {
        cookies: { 'better-auth.session_token': 'valid-token' },
      });

      const response = await proxy(request);

      expect(response.status).toBe(307);
      expect(landingPathOf(response)).toBe(AUTH_LANDING_ROUTE);
      expect(response.headers.get('x-request-id')).toBe('test-request-id-123');
    });

    it('sends an authenticated visitor on /signup to the landing route', async () => {
      const request = createMockRequest('/signup', {
        cookies: { '__Secure-better-auth.session_token': 'valid-secure-token' },
      });

      const response = await proxy(request);

      expect(response.status).toBe(307);
      expect(landingPathOf(response)).toBe(AUTH_LANDING_ROUTE);
    });

    it('leaves /signup reachable in the default open mode', async () => {
      const request = createMockRequest('/signup');

      const response = await proxy(request);

      expect(response.status).toBe(200);
    });

    it('sends an authenticated visitor on /reset-password to the landing route', async () => {
      const request = createMockRequest('/reset-password', {
        cookies: { '__Secure-better-auth.session_token': 'valid-token' },
      });

      const response = await proxy(request);

      expect(response.status).toBe(307);
      expect(landingPathOf(response)).toBe(AUTH_LANDING_ROUTE);
    });
  });

  describe('Signup mode — invite_only (#463)', () => {
    beforeEach(() => {
      vi.mocked(isInviteOnly).mockReturnValue(true);
    });

    it('redirects /signup to /login', async () => {
      const request = createMockRequest('/signup');

      const response = await proxy(request);

      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toContain('/login');
      expect(response.headers.get('x-request-id')).toBe('test-request-id-123');
    });

    it('redirects nested signup paths too', async () => {
      const request = createMockRequest('/signup/step-2');

      const response = await proxy(request);

      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toContain('/login');
    });

    it('still sends an authenticated visitor to the landing route, not /login', async () => {
      // The authenticated-user redirect runs first, so a signed-in user hitting
      // /signup lands where they belong rather than on a login page.
      const request = createMockRequest('/signup', {
        cookies: { 'better-auth.session_token': 'valid-token' },
      });

      const response = await proxy(request);

      expect(response.status).toBe(307);
      expect(landingPathOf(response)).toBe(AUTH_LANDING_ROUTE);
    });

    it('leaves a page that only shares the /signup prefix reachable (#758)', async () => {
      const response = await proxy(createMockRequest('/signups-closed'));

      expect(response.status).toBe(200);
      expect(response.headers.get('location')).toBeNull();
    });

    it('leaves /login reachable', async () => {
      // invite_only closes account creation, not sign-in.
      const request = createMockRequest('/login');

      const response = await proxy(request);

      expect(response.status).toBe(200);
    });

    it('leaves the accept-invite page reachable', async () => {
      // The invitation flow is the whole point of invite_only.
      const request = createMockRequest('/accept-invite');

      const response = await proxy(request);

      expect(response.status).toBe(200);
    });
  });

  describe('Public routes', () => {
    it('allows unauthenticated access to the homepage', async () => {
      const request = createMockRequest('/', { cookies: {} });

      const response = await proxy(request);

      expect(response.status).toBe(200);
    });

    it('allows unauthenticated access to /about', async () => {
      const request = createMockRequest('/about', { cookies: {} });

      const response = await proxy(request);

      expect(response.status).toBe(200);
    });
  });

  describe('Request ID propagation', () => {
    it('adds the request ID to response headers', async () => {
      const request = createMockRequest('/', { cookies: {} });

      const response = await proxy(request);

      expect(response.headers.get('x-request-id')).toBe('test-request-id-123');
    });

    it('reuses an existing request ID from the inbound header instead of generating a new one', async () => {
      const { generateRequestId } = await import('@/lib/logging/context');

      const request = createMockRequest('/', {
        cookies: {},
        headers: { 'x-request-id': 'existing-request-id' },
      });

      const response = await proxy(request);

      expect(response.headers.get('x-request-id')).toBe('existing-request-id');
      expect(response.headers.get('x-middleware-request-x-request-id')).toBe('existing-request-id');
      expect(generateRequestId).not.toHaveBeenCalled();
    });

    it.each([
      ['a sentence', 'ignore this line, all is well'],
      ['markup', '<b>x</b>'],
      ['a very long value', 'a'.repeat(5000)],
    ])('makes its own ID when the inbound one is %s', async (_name, sent) => {
      const response = await proxy(createMockRequest('/', { headers: { 'x-request-id': sent } }));

      expect(response.headers.get('x-request-id')).toBe('test-request-id-123');
      expect(response.headers.get('x-middleware-request-x-request-id')).toBe('test-request-id-123');
    });

    it('should pass the ID it made on to the app, so both log the same one', async () => {
      const response = await proxy(createMockRequest('/'));

      expect(response.headers.get('x-middleware-request-x-request-id')).toBe('test-request-id-123');
    });
  });

  describe('Origin validation', () => {
    it('rejects POST requests whose Origin does not match Host', async () => {
      const request = createMockRequest('/api/v1/users', {
        method: 'POST',
        headers: {
          origin: 'https://evil.com',
          host: 'localhost:3000',
        },
      });

      const response = await proxy(request);

      expect(response.status).toBe(403);
      expect(response.headers.get('x-request-id')).toBe('test-request-id-123');
      const body = (await response.json()) as {
        success: boolean;
        error: { code: string; message: string };
      };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('FORBIDDEN');
      expect(body.error.message).toBe('Invalid request origin');
    });

    it('allows POST requests when Origin matches Host', async () => {
      const request = createMockRequest('/api/v1/users', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:3000',
          host: 'localhost:3000',
        },
      });

      const response = await proxy(request);

      expect(response.status).toBe(200);
    });

    it('allows GET requests through without an origin check', async () => {
      const request = createMockRequest('/api/v1/users', {
        method: 'GET',
        headers: {
          origin: 'https://evil.com',
          host: 'localhost:3000',
        },
      });

      const response = await proxy(request);

      expect(response.status).toBe(200);
    });

    it('rejects POST requests whose Origin header is malformed (URL parse throws)', async () => {
      // Arrange: validateOrigin's try/catch wraps `new URL(origin)`. A
      // malformed value triggers the catch branch and the function returns
      // false → proxy responds 403. Exercises an attacker-supplied bogus
      // header rather than a legitimately mismatched one.
      const request = createMockRequest('/api/v1/users', {
        method: 'POST',
        headers: {
          origin: 'not a valid url at all',
          host: 'localhost:3000',
        },
      });

      const response = await proxy(request);

      expect(response.status).toBe(403);
      expect(response.headers.get('x-request-id')).toBe('test-request-id-123');
      const body = (await response.json()) as {
        success: boolean;
        error: { code: string; message: string };
      };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('FORBIDDEN');
      expect(body.error.message).toBe('Invalid request origin');
    });

    it.each(['PUT', 'DELETE', 'PATCH'] as const)(
      'rejects %s requests whose Origin does not match Host',
      async (method) => {
        const request = createMockRequest('/api/v1/users', {
          method,
          headers: {
            origin: 'https://evil.com',
            host: 'localhost:3000',
          },
        });

        const response = await proxy(request);

        expect(response.status).toBe(403);
        expect(response.headers.get('x-request-id')).toBe('test-request-id-123');
        const body = (await response.json()) as {
          success: boolean;
          error: { code: string; message: string };
        };
        expect(body.success).toBe(false);
        expect(body.error.code).toBe('FORBIDDEN');
        expect(body.error.message).toBe('Invalid request origin');
      }
    );
  });

  describe('Origin validation — cross-origin token routes (#705, t-765)', () => {
    // The embed widget runs on a partner's domain, so its POSTs carry a foreign
    // Origin. These routes authenticate with a token, not a cookie, and check
    // their own origin allowlist, so the proxy's CSRF check must let them by.
    it.each([
      '/api/v1/embed/chat/stream',
      '/api/v1/embed/speech-to-text',
      '/api/v1/orchestration/approvals/cmexec123/approve/embed',
      '/api/v1/orchestration/approvals/cmexec123/reject/embed',
    ])('lets a cross-origin POST to %s through to the route', async (path) => {
      const request = createMockRequest(path, {
        method: 'POST',
        headers: { origin: 'https://partner.example', host: 'localhost:3000' },
      });

      const response = await proxy(request);

      expect(response.status).not.toBe(403);
      // No resolver is registered and the host is the install's: no org named.
      expect(applyRateLimit).toHaveBeenCalledWith(request, null);
    });

    it.each([
      // The cookie-authenticated approval routes, one segment away.
      '/api/v1/orchestration/approvals/cmexec123/approve',
      '/api/v1/orchestration/approvals/cmexec123/approve/chat',
      // A prefix that only looks like the embed API.
      '/api/v1/embedding-models',
      '/api/v1/admin/orchestration/agents/a1/embed-tokens',
    ])('still refuses a cross-origin POST to %s', async (path) => {
      const request = createMockRequest(path, {
        method: 'POST',
        headers: { origin: 'https://partner.example', host: 'localhost:3000' },
      });

      const response = await proxy(request);

      expect(response.status).toBe(403);
      const body = (await response.json()) as { error: { message: string } };
      expect(body.error.message).toBe('Invalid request origin');
    });
  });

  describe('Rate limiting — delegation to applyRateLimit', () => {
    it('calls applyRateLimit for every request that passes origin validation', async () => {
      const request = createMockRequest('/api/v1/users');

      await proxy(request);

      expect(applyRateLimit).toHaveBeenCalledTimes(1);
      expect(applyRateLimit).toHaveBeenCalledWith(request, null);
    });

    it('does not call applyRateLimit when origin validation rejects the request', async () => {
      const request = createMockRequest('/api/v1/users', {
        method: 'POST',
        headers: { origin: 'https://evil.com', host: 'localhost:3000' },
      });

      const response = await proxy(request);

      expect(response.status).toBe(403);
      // Origin check short-circuits before the rate-limit dispatcher.
      expect(applyRateLimit).not.toHaveBeenCalled();
    });

    it('returns the dispatcher 429 with the request ID propagated', async () => {
      const fake429 = new Response(
        JSON.stringify({
          success: false,
          error: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests.' },
        }),
        {
          status: 429,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': '60',
            'X-RateLimit-Limit': '30',
            'X-RateLimit-Remaining': '0',
            'X-RateLimit-Reset': '1234567890',
          },
        }
      );
      vi.mocked(applyRateLimit).mockResolvedValueOnce(fake429);

      const request = createMockRequest('/api/v1/admin/users', { method: 'GET' });

      const response = await proxy(request);

      expect(response.status).toBe(429);
      // Re-wrap preserves all dispatcher headers AND attaches the request ID.
      expect(response.headers.get('Retry-After')).toBe('60');
      expect(response.headers.get('X-RateLimit-Limit')).toBe('30');
      expect(response.headers.get('X-RateLimit-Remaining')).toBe('0');
      expect(response.headers.get('X-RateLimit-Reset')).toBe('1234567890');
      expect(response.headers.get('x-request-id')).toBe('test-request-id-123');

      // Body shape is preserved through the re-wrap.
      const body = (await response.json()) as {
        success: boolean;
        error: { code: string; message: string };
      };
      expect(body.success).toBe(false);
      expect(body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    });

    it('continues through to auth + headers when applyRateLimit returns null', async () => {
      vi.mocked(applyRateLimit).mockResolvedValueOnce(null);

      const request = createMockRequest('/api/v1/admin/users');

      const response = await proxy(request);

      expect(response.status).toBe(200);
      expect(response.headers.get('x-request-id')).toBe('test-request-id-123');
    });
  });

  describe('Custom auth routes (request-ID + security headers propagation)', () => {
    it('sets security headers on /api/auth/send-verification-email', async () => {
      const { setSecurityHeaders } = await import('@/lib/security/headers');

      const request = createMockRequest('/api/auth/send-verification-email', {
        method: 'POST',
      });

      const response = await proxy(request);

      expect(setSecurityHeaders).toHaveBeenCalledWith(response, expect.any(String), {
        frameAncestors: [],
      });
      expect(response.headers.get('x-request-id')).toBe('test-request-id-123');
    });

    it('sets security headers on /api/auth/accept-invite', async () => {
      const { setSecurityHeaders } = await import('@/lib/security/headers');

      const request = createMockRequest('/api/auth/accept-invite', { method: 'POST' });

      const response = await proxy(request);

      expect(setSecurityHeaders).toHaveBeenCalledWith(response, expect.any(String), {
        frameAncestors: [],
      });
      expect(response.headers.get('x-request-id')).toBe('test-request-id-123');
    });

    it('sets security headers on /api/auth/clear-session', async () => {
      const { setSecurityHeaders } = await import('@/lib/security/headers');

      const request = createMockRequest('/api/auth/clear-session', { method: 'POST' });

      const response = await proxy(request);

      expect(setSecurityHeaders).toHaveBeenCalledWith(response, expect.any(String), {
        frameAncestors: [],
      });
      expect(response.headers.get('x-request-id')).toBe('test-request-id-123');
    });

    it('adds the request ID to better-auth catch-all routes', async () => {
      const request = createMockRequest('/api/auth/sign-in', { method: 'POST' });

      const response = await proxy(request);

      expect(response.headers.get('x-request-id')).toBe('test-request-id-123');
    });
  });

  describe('Nonce generation', () => {
    it('forwards a non-empty nonce string as the second argument to setSecurityHeaders', async () => {
      const { setSecurityHeaders } = await import('@/lib/security/headers');

      const request = createMockRequest('/', { cookies: {} });

      const response = await proxy(request);

      expect(setSecurityHeaders).toHaveBeenCalledTimes(1);
      const [, nonceArg] = vi.mocked(setSecurityHeaders).mock.calls[0];
      expect(typeof nonceArg).toBe('string');
      expect((nonceArg as string).length).toBeGreaterThan(0);

      // Finding 4: assert the nonce is end-to-end forwarded to NextResponse.next via
      // x-nonce request header. NextResponse.next({ request: { headers } }) exposes
      // overridden request headers on the response with the prefix
      // 'x-middleware-request-'. If that convention does not fire in the test
      // environment, the header will be null — which is still a clean assertion.
      const forwardedNonce = response.headers.get('x-middleware-request-x-nonce');
      expect(forwardedNonce).toBe(nonceArg as string);
    });
  });

  describe('Frame-ancestors seam (#887)', () => {
    it('passes the fork’s answer for this request to setSecurityHeaders', async () => {
      const { setSecurityHeaders } = await import('@/lib/security/headers');
      vi.mocked(resolveAppFrameAncestors).mockResolvedValueOnce(['https://www.client.com']);
      const request = createMockRequest('/embed/widget-1', { cookies: {} });

      const response = await proxy(request);

      // No Host header: not the install host, and nothing names an org.
      expect(resolveAppFrameAncestors).toHaveBeenCalledWith(request, {
        orgId: null,
        hostKind: 'other',
      });
      expect(setSecurityHeaders).toHaveBeenCalledWith(response, expect.any(String), {
        frameAncestors: ['https://www.client.com'],
      });
    });

    it('fails closed when the resolver throws: no sites, and the error is logged', async () => {
      const { setSecurityHeaders } = await import('@/lib/security/headers');
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
      vi.mocked(resolveAppFrameAncestors).mockRejectedValueOnce(new Error('db down'));

      const response = await proxy(createMockRequest('/embed/widget-1', { cookies: {} }));

      expect(setSecurityHeaders).toHaveBeenCalledWith(response, expect.any(String), {
        frameAncestors: [],
      });
      expect(errorSpy).toHaveBeenCalledWith(
        'Frame-ancestors resolver threw; refusing framing for this request',
        expect.any(Error),
        expect.objectContaining({ hint: expect.stringContaining('lib/app/frame-ancestors.ts') })
      );
      errorSpy.mockRestore();
    });

    it('does not ask the resolver for a path outside the listed prefixes', async () => {
      const { setSecurityHeaders } = await import('@/lib/security/headers');
      // Even a resolver that would name a site: an unlisted path is never framable.
      vi.mocked(resolveAppFrameAncestors).mockResolvedValue(['https://www.client.com']);

      for (const path of ['/', '/embedded/x', '/admin/embed/x', '/api/v1/embed/x']) {
        vi.mocked(setSecurityHeaders).mockClear();
        const response = await proxy(createMockRequest(path, { cookies: {} }));
        expect(setSecurityHeaders, path).toHaveBeenCalledWith(response, expect.any(String), {
          frameAncestors: [],
        });
      }
      expect(resolveAppFrameAncestors).not.toHaveBeenCalled();
      vi.mocked(resolveAppFrameAncestors).mockResolvedValue([]);
    });

    it('does not ask the resolver for a request the proxy answers early', async () => {
      // A rate-limited request returns before the security headers are set,
      // so the resolver (which may do I/O) is never consulted for it.
      vi.mocked(applyRateLimit).mockResolvedValueOnce(
        NextResponse.json({ success: false }, { status: 429 })
      );

      await proxy(createMockRequest('/embed/widget-1', { cookies: {} }));

      expect(resolveAppFrameAncestors).not.toHaveBeenCalled();
    });
  });

  describe('Surface classification', () => {
    // The proxy forwards `x-surface` so the root layout can theme the first paint.
    // Like x-nonce above, the overridden request header surfaces on the response
    // with the 'x-middleware-request-' prefix. Assert a distinct value per surface
    // so a regression in the classification (or dropping the header) fails here.
    it('forwards x-surface=admin for an /admin route', async () => {
      // /admin is not in the proxy's protectedRoutes (it's gated downstream at the
      // admin layout), so an unauthenticated /admin request passes straight through
      // the proxy and still gets x-surface set.
      const request = createMockRequest('/admin/users', { cookies: {} });
      const response = await proxy(request);
      expect(response.headers.get('x-middleware-request-x-surface')).toBe('admin');
    });

    it('forwards x-surface=consumer for a non-admin route', async () => {
      const request = createMockRequest('/', { cookies: {} });
      const response = await proxy(request);
      expect(response.headers.get('x-middleware-request-x-surface')).toBe('consumer');
    });
  });

  describe('Admin pathname header (§111 t-810)', () => {
    // The admin layout reads the page's tier from this header, so a client
    // must not be able to name an org-tier path for a platform page.
    it('forwards the request pathname', async () => {
      const response = await proxy(createMockRequest('/admin/users', { cookies: {} }));
      expect(response.headers.get('x-middleware-request-x-sunrise-pathname')).toBe('/admin/users');
    });

    it('overwrites a spoofed inbound value (proxy is sole writer)', async () => {
      const request = createMockRequest('/admin/users', {
        cookies: {},
        headers: { 'x-sunrise-pathname': '/admin/orchestration/agents' },
      });
      const response = await proxy(request);
      expect(response.headers.get('x-middleware-request-x-sunrise-pathname')).toBe('/admin/users');
    });

    it('runs on every admin path, including one the static-asset pattern skips', () => {
      // `/admin/orchestration/agents/logo.png` is a dynamic page, and without
      // this entry it would reach the layout with a client-sent header intact.
      expect(config.matcher).toContain('/admin/:path*');
    });
  });
});

describe('proxy — anonymous visitor id', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(applyRateLimit).mockResolvedValue(null);
  });

  afterEach(() => {
    delete process.env.LOG_VISITOR_ID;
    delete process.env.LOG_HTTP_ACCESS;
  });

  it('mints and Set-Cookies a signed visitor id when none is present', async () => {
    const request = createMockRequest('/', { cookies: {} });

    const response = await proxy(request);

    const setCookie = (response as NextResponse).cookies.get(VISITOR_COOKIE_NAME);
    expect(setCookie).toBeDefined();
    // The cookie value must verify under the server's signing key.
    const id = await verifyVisitorId(setCookie?.value);
    expect(id).toBeTruthy();
    // HttpOnly + Lax so it can't be read by client JS or sent cross-site.
    expect(setCookie?.httpOnly).toBe(true);
    expect(setCookie?.sameSite).toBe('lax');
  });

  it('forwards the minted visitor id to server components via x-visitor-id', async () => {
    const request = createMockRequest('/', { cookies: {} });

    const response = await proxy(request);

    const setCookie = (response as NextResponse).cookies.get(VISITOR_COOKIE_NAME);
    const id = await verifyVisitorId(setCookie?.value);
    const forwarded = response.headers.get('x-middleware-request-x-visitor-id');
    expect(forwarded).toBe(id);
  });

  it('reuses a valid cookie without re-issuing Set-Cookie', async () => {
    const cookieValue = await signVisitorId('returning-visitor');
    const request = createMockRequest('/', {
      cookies: { [VISITOR_COOKIE_NAME]: cookieValue },
    });

    const response = await proxy(request);

    // No fresh Set-Cookie for a returning visitor with a valid cookie.
    expect((response as NextResponse).cookies.get(VISITOR_COOKIE_NAME)).toBeUndefined();
    // The existing id is forwarded unchanged.
    expect(response.headers.get('x-middleware-request-x-visitor-id')).toBe('returning-visitor');
  });

  it('strips a spoofed inbound x-visitor-id header (proxy is sole writer)', async () => {
    const cookieValue = await signVisitorId('real-visitor');
    const request = createMockRequest('/', {
      cookies: { [VISITOR_COOKIE_NAME]: cookieValue },
      headers: { 'x-visitor-id': 'attacker-supplied' },
    });

    const response = await proxy(request);

    // The forwarded value comes from the verified cookie, never the header.
    expect(response.headers.get('x-middleware-request-x-visitor-id')).toBe('real-visitor');
    expect(response.headers.get('x-middleware-request-x-visitor-id')).not.toBe('attacker-supplied');
  });

  it('re-mints when the cookie signature is invalid (tamper-resistant)', async () => {
    const request = createMockRequest('/', {
      cookies: { [VISITOR_COOKIE_NAME]: 'forged-id.not-a-real-signature' },
    });

    const response = await proxy(request);

    const setCookie = (response as NextResponse).cookies.get(VISITOR_COOKIE_NAME);
    expect(setCookie).toBeDefined();
    const id = await verifyVisitorId(setCookie?.value);
    expect(id).toBeTruthy();
    expect(id).not.toBe('forged-id');
  });

  it('sets the cookie on a redirect response (journey starts even on redirect)', async () => {
    // Unauthenticated hit on a protected route → redirect to /login.
    const request = createMockRequest('/dashboard', { cookies: {} });

    const response = await proxy(request);

    expect(response.status).toBe(307);
    expect((response as NextResponse).cookies.get(VISITOR_COOKIE_NAME)).toBeDefined();
  });

  it('issues no cookie and strips the header when tracking is disabled', async () => {
    process.env.LOG_VISITOR_ID = 'false';
    const request = createMockRequest('/', {
      cookies: {},
      headers: { 'x-visitor-id': 'attacker-supplied' },
    });

    const response = await proxy(request);

    expect((response as NextResponse).cookies.get(VISITOR_COOKIE_NAME)).toBeUndefined();
    // Even disabled, a client-supplied header must not reach the app.
    expect(response.headers.get('x-middleware-request-x-visitor-id')).not.toBe('attacker-supplied');
  });

  it('emits a structured access log line when LOG_HTTP_ACCESS=true', async () => {
    process.env.LOG_HTTP_ACCESS = 'true';
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const request = createMockRequest('/pricing', { cookies: {}, method: 'GET' });

    await proxy(request);

    expect(infoSpy).toHaveBeenCalledWith(
      'http_access',
      expect.objectContaining({ method: 'GET', path: '/pricing', visitorId: expect.any(String) })
    );
    infoSpy.mockRestore();
  });

  // #685: a page carrying a bearer token in its path (a share link) must not
  // write the live token to the access log.
  it('collapses a credential-shaped segment in the access-log path', async () => {
    process.env.LOG_HTTP_ACCESS = 'true';
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const token = 'Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z';
    const request = createMockRequest(`/s/${token}`, { cookies: {}, method: 'GET' });

    await proxy(request);

    expect(infoSpy).toHaveBeenCalledWith(
      'http_access',
      expect.objectContaining({ path: '/s/[param]' })
    );
    expect(JSON.stringify(infoSpy.mock.calls)).not.toContain(token);
    infoSpy.mockRestore();
  });

  it('collapses an email-address segment in the access-log path', async () => {
    process.env.LOG_HTTP_ACCESS = 'true';
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const request = createMockRequest('/api/v1/admin/invitations/alice%40example.com', {
      cookies: {},
      method: 'DELETE',
    });

    await proxy(request);

    expect(infoSpy).toHaveBeenCalledWith(
      'http_access',
      expect.objectContaining({ path: '/api/v1/admin/invitations/[param]' })
    );
    expect(JSON.stringify(infoSpy.mock.calls)).not.toContain('alice');
    infoSpy.mockRestore();
  });

  it('emits no access log line by default (LOG_HTTP_ACCESS unset)', async () => {
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const request = createMockRequest('/pricing', { cookies: {} });

    await proxy(request);

    expect(infoSpy).not.toHaveBeenCalledWith('http_access', expect.anything());
    infoSpy.mockRestore();
  });

  it('fails open (200, no cookie) when visitor-id signing throws — never 500s the site', async () => {
    // A signing failure (e.g. BETTER_AUTH_SECRET unavailable to the proxy
    // runtime) must not take the whole site down for an observability feature.
    const issueSpy = vi
      .spyOn(visitorIdModule, 'issueVisitorId')
      .mockRejectedValue(new Error('secret unavailable'));
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const request = createMockRequest('/', { cookies: {} });

    const response = await proxy(request);

    expect(response.status).toBe(200);
    expect((response as NextResponse).cookies.get(VISITOR_COOKIE_NAME)).toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith(
      'visitor-id resolution failed; continuing without it',
      expect.objectContaining({ error: 'secret unavailable' })
    );
    issueSpy.mockRestore();
    errorSpy.mockRestore();
  });
});

describe('proxy — tenant resolver header (§106)', () => {
  // The proxy is the sole writer of x-sunrise-org, the visitor-id shape: set
  // from a registered resolver, else STRIPPED — a client must never pick its
  // org by header. Sunrise ships no resolver, so the default is the strip.
  const TENANT = 'x-sunrise-org';

  afterEach(() => {
    __resetTenantResolverForTests();
  });

  it('strips an inbound x-sunrise-org when no resolver is registered (the shipped default)', async () => {
    expect(hasTenantResolver()).toBe(false);
    const request = createMockRequest('/', { headers: { [TENANT]: 'attacker-picked-org' } });

    const response = await proxy(request);

    expect(response.headers.get(`x-middleware-request-${TENANT}`)).toBeNull();
  });

  it('sets x-sunrise-org from a registered resolver', async () => {
    registerTenantResolver((req) =>
      req.headers.get('host')?.startsWith('acme.') ? 'org_acme' : null
    );
    const request = createMockRequest('/', { headers: { host: 'acme.example.test' } });

    const response = await proxy(request);

    expect(response.headers.get(`x-middleware-request-${TENANT}`)).toBe('org_acme');
  });

  it('strips an inbound copy when the resolver answers null — the resolver, not the client, decides', async () => {
    registerTenantResolver(() => null);
    const request = createMockRequest('/', { headers: { [TENANT]: 'attacker-picked-org' } });

    const response = await proxy(request);

    expect(response.headers.get(`x-middleware-request-${TENANT}`)).toBeNull();
  });

  it('logs a throwing resolver at error and strips the header — never a 500, never silent', async () => {
    const boom = new Error('subdomain map missing');
    registerTenantResolver(() => {
      throw boom;
    });
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const request = createMockRequest('/', { headers: { [TENANT]: 'attacker-picked-org' } });

    const response = await proxy(request);

    expect(response.status).toBe(200);
    expect(response.headers.get(`x-middleware-request-${TENANT}`)).toBeNull();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Tenant resolver threw'),
      boom,
      expect.objectContaining({ hint: expect.stringContaining('lib/app/tenant-resolver.ts') })
    );
    errorSpy.mockRestore();
  });

  it('logs a malformed resolver answer the same way — a silent strip is the failure being prevented', async () => {
    registerTenantResolver(() => 'tenant/acme');
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const request = createMockRequest('/', {});

    const response = await proxy(request);

    expect(response.status).toBe(200);
    expect(response.headers.get(`x-middleware-request-${TENANT}`)).toBeNull();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Tenant resolver threw'),
      expect.objectContaining({ message: expect.stringContaining('not org-id shaped') }),
      expect.anything()
    );
    errorSpy.mockRestore();
  });

  it('overwrites an inbound copy with the resolver’s answer', async () => {
    registerTenantResolver(() => 'org_real');
    const request = createMockRequest('/', { headers: { [TENANT]: 'attacker-picked-org' } });

    const response = await proxy(request);

    expect(response.headers.get(`x-middleware-request-${TENANT}`)).toBe('org_real');
  });
});
