/**
 * Request Context & Tracing Utilities
 *
 * Provides functions for:
 * - Generating unique request IDs for distributed tracing
 * - Extracting request context from headers
 * - Getting user/session context from authentication
 *
 * Request IDs enable tracing a single user action across:
 * - Browser (client-side logs)
 * - API routes (server-side logs)
 * - Database operations
 * - Error tracking systems
 *
 * @example
 * ```typescript
 * // In proxy.ts or API routes:
 * const requestId = await getRequestId();
 * const logger = createLogger({ requestId });
 * logger.info('Request received');
 * ```
 */

import { nanoid } from 'nanoid';
import { headers } from 'next/headers';
import { auth } from '@/lib/auth/config';
import { VISITOR_HEADER_NAME } from '@/lib/logging/visitor-id';
import { collapseDynamicSegments } from '@/lib/logging/redact-path';
import { acceptRequestId } from '@/lib/logging/request-id';
import { getTenantContext } from '@/lib/tenancy/context';

/**
 * Generate a unique request ID
 * Uses nanoid for cryptographically strong IDs
 * Format: 16-character alphanumeric string
 *
 * @example 'v1StGXR8_Z5jdHi6'
 */
export function generateRequestId(): string {
  return nanoid(16);
}

/**
 * Get the request ID from headers
 * Returns the ID in the headers when it looks like one, or generates a new one
 *
 * The request ID is passed through the system via the 'x-request-id' header:
 * 1. Generated in proxy.ts for incoming requests
 * 2. Included in response headers to client
 * 3. Client includes it in subsequent API calls
 * 4. All logs for a request chain share the same ID
 *
 * @example
 * ```typescript
 * const requestId = await getRequestId();
 * // Use in logger: logger.withContext({ requestId })
 * ```
 */
export async function getRequestId(): Promise<string> {
  const headersList = await headers();
  return acceptRequestId(headersList.get('x-request-id')) ?? generateRequestId();
}

/**
 * Get the durable anonymous visitor ID from headers
 *
 * Set by the proxy from the verified signed cookie (see
 * `lib/logging/visitor-id.ts`). Returns `undefined` when visitor tracking
 * is disabled, or on a cross-site request where the SameSite=Lax cookie
 * isn't sent (e.g. a third-party embed POST).
 *
 * @example
 * ```typescript
 * const visitorId = await getVisitorId();
 * const events = streamChat({ ...request, visitorId });
 * ```
 */
export async function getVisitorId(): Promise<string | undefined> {
  const headersList = await headers();
  return headersList.get(VISITOR_HEADER_NAME) || undefined;
}

/**
 * Get full request context for logging
 * Extracts relevant information from the request
 *
 * @param request - Optional Request object (for API routes)
 * @returns Request context including ID, method, user agent. There is
 *   deliberately no URL (#685): this context is bound to every line a route
 *   logs and redaction is by key name, so a token or email in the query string
 *   or a credential in the path would be logged verbatim. Use
 *   `getEndpointPath()` for a loggable path.
 *
 * @example
 * ```typescript
 * export async function GET(request: NextRequest) {
 *   const context = await getRequestContext(request);
 *   const logger = createLogger(context);
 *   logger.info('API request received');
 * }
 * ```
 */
export async function getRequestContext(request?: Request): Promise<{
  requestId: string;
  visitorId?: string;
  orgId?: string;
  method?: string;
  userAgent?: string;
}> {
  const headersList = await headers();
  const requestId = acceptRequestId(headersList.get('x-request-id')) ?? generateRequestId();

  return {
    requestId,
    // Durable anonymous visitor id, set by the proxy from the verified
    // signed cookie (see lib/logging/visitor-id.ts). Present for anonymous
    // and authenticated callers alike; absent when tracking is disabled.
    visitorId: headersList.get(VISITOR_HEADER_NAME) || undefined,
    // The org this request acts for (§106), read from the tenant context the
    // guard entered — so scoping a breach to an org is a lookup on the logs,
    // not a reconstruction. Absent outside a guarded request and for a
    // platform credential.
    orgId: getTenantContext()?.orgId ?? undefined,
    method: request?.method,
    userAgent: headersList.get('user-agent') || undefined,
  };
}

/**
 * Get user context from current session
 * Extracts user ID, session ID, and email from better-auth session
 *
 * @returns User context if authenticated, empty object if not
 *
 * @example
 * ```typescript
 * const userContext = await getUserContext();
 * const logger = createLogger(userContext);
 * logger.info('User action', { action: 'delete-account' });
 * ```
 */
export async function getUserContext(): Promise<{
  userId?: string;
  sessionId?: string;
  email?: string;
}> {
  try {
    const session = await auth.api.getSession({
      headers: await headers(),
    });

    if (!session) {
      return {};
    }

    return {
      userId: session.user.id,
      sessionId: session.session.id,
      email: session.user.email,
    };
  } catch {
    // If auth fails, return empty context (don't throw)
    // We don't want logging utilities to break the request
    return {};
  }
}

/**
 * Get combined request and user context
 * Convenience function that merges request and user context
 *
 * @param request - Optional Request object
 * @returns Combined context for logging
 *
 * @example
 * ```typescript
 * export async function POST(request: NextRequest) {
 *   const context = await getFullContext(request);
 *   const logger = createLogger(context);
 *   logger.info('User created resource', { resourceType: 'post' });
 * }
 * ```
 */
export async function getFullContext(request?: Request): Promise<{
  requestId: string;
  visitorId?: string;
  orgId?: string;
  method?: string;
  userAgent?: string;
  userId?: string;
  sessionId?: string;
  email?: string;
}> {
  const [requestContext, userContext] = await Promise.all([
    getRequestContext(request),
    getUserContext(),
  ]);

  return {
    ...requestContext,
    ...userContext,
  };
}

/**
 * Extract a loggable endpoint path from a request (#685)
 *
 * The pathname without query string or fragment (even when the URL does not
 * parse), with id- and credential-shaped segments collapsed to `[param]` by
 * `collapseDynamicSegments()` — the logger redacts by key name only, so a
 * token in a route path would otherwise be logged verbatim. A route whose
 * credential segment the heuristic cannot recognise declares it
 * (`lib/app/credential-paths.ts`), or pins its pattern:
 * `getRouteLogger(request, { endpoint })`.
 *
 * @example
 * ```typescript
 * getEndpointPath(request)
 * // Input: '/api/v1/users/cmtd5heg2001804ky8pgo6odx/posts?page=1'
 * // Output: '/api/v1/users/[param]/posts'
 * ```
 */
export function getEndpointPath(request: Request): string {
  let pathname: string;
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    pathname = request.url.replace(/[?#][\s\S]*$/, '');
  }
  return collapseDynamicSegments(pathname);
}

/**
 * Get client IP address from request
 * Checks various headers in order of preference
 *
 * Useful for rate limiting and security logging
 *
 * @example
 * ```typescript
 * const ip = await getClientIp();
 * logger.warn('Suspicious activity', { ip, action: 'multiple-failed-logins' });
 * ```
 */
export async function getClientIp(): Promise<string | undefined> {
  const headersList = await headers();

  // Check headers in order of preference
  const ipHeaders = [
    'x-forwarded-for', // Most common proxy header
    'x-real-ip', // nginx
    'cf-connecting-ip', // Cloudflare
    'x-client-ip', // Apache
    'x-cluster-client-ip', // Rackspace LB
  ];

  for (const header of ipHeaders) {
    const value = headersList.get(header);
    if (value) {
      // x-forwarded-for can contain multiple IPs: "client, proxy1, proxy2"
      // Return the first (client) IP
      return value.split(',')[0].trim();
    }
  }

  return undefined;
}
