# API Headers & Middleware

HTTP header management for security, performance, and API functionality.

## Security Headers

**Implemented in:** `lib/security/headers.ts`, `proxy.ts`

All security headers are set via `setSecurityHeaders()` in the proxy middleware. A per-request nonce is generated and forwarded to server components via the `x-nonce` request header:

```typescript
// proxy.ts
import { setSecurityHeaders } from '@/lib/security/headers';

const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
const requestHeaders = new Headers(request.headers);
requestHeaders.set('x-nonce', nonce);
const response = NextResponse.next({ request: { headers: requestHeaders } });
setSecurityHeaders(response, nonce);
```

### Headers Applied

| Header                      | Value                                           | Purpose                         |
| --------------------------- | ----------------------------------------------- | ------------------------------- |
| `Content-Security-Policy`   | Environment-specific (see below)                | XSS and injection protection    |
| `X-Frame-Options`           | `DENY`, unless a fork lets sites frame the page | Prevent clickjacking            |
| `X-Content-Type-Options`    | `nosniff`                                       | Prevent MIME sniffing           |
| `Referrer-Policy`           | `strict-origin-when-cross-origin`               | Control referrer leakage        |
| `Permissions-Policy`        | `geolocation=(), microphone=(self), camera=()`  | Disable unused browser features |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains`           | Force HTTPS (production only)   |

**Note:** `X-XSS-Protection` is intentionally NOT set. It's deprecated and can introduce XSS vulnerabilities in older browsers. CSP provides better protection.

## Content Security Policy (CSP)

**Implemented in:** `lib/security/headers.ts`

Environment-aware CSP with automatic analytics provider allowlisting:

### Development CSP

Permissive for HMR and Fast Refresh:

- `'unsafe-eval'` for Next.js HMR
- `'unsafe-inline'` for scripts/styles
- WebSocket connections for HMR

### Production CSP

Strict for maximum security:

- No `'unsafe-eval'`
- `'unsafe-inline'` only for styles (required for Tailwind)
- Per-request nonce in `script-src` (`'nonce-{nonce}'`) — allows Next.js hydration scripts without `'unsafe-inline'`
- `frame-ancestors: 'none'` prevents clickjacking
- CSP violation reporting to `/api/csp-report`

### Nonce-Based Script Allowlisting

Middleware generates a cryptographic nonce on every request and embeds it in `script-src`. This allows specific inline `<script>` tags to execute without requiring `'unsafe-inline'`.

**How it works:**

1. `proxy.ts` generates a base64-encoded UUID nonce and sets it on the outbound request as `x-nonce`
2. Server components read the nonce via `headers().get('x-nonce')` and apply it to inline `<script>` tags
3. The same nonce is passed to `setSecurityHeaders()`, which inserts `'nonce-{nonce}'` into `script-src`

**Reading the nonce in a server component:**

```typescript
import { headers } from 'next/headers';

const headersList = await headers();
const nonce = headersList.get('x-nonce') ?? undefined;
// <script nonce={nonce} suppressHydrationWarning ...>
```

**`suppressHydrationWarning` is required** on nonced `<script>` tags. Browsers remove `nonce` attributes from the DOM after applying CSP, so React hydration would see a mismatch between server-rendered HTML (with nonce) and the stripped DOM (without nonce). `suppressHydrationWarning` prevents the hydration error.

### Analytics Provider Allowlisting

CSP automatically allows configured analytics providers:

```typescript
// Environment variables → CSP directives
NEXT_PUBLIC_POSTHOG_KEY → PostHog domains in script-src, connect-src
NEXT_PUBLIC_GA4_MEASUREMENT_ID → Google Analytics domains
NEXT_PUBLIC_PLAUSIBLE_DOMAIN → Plausible domains
```

### Extending CSP for Specific Routes

```typescript
import { extendCSP } from '@/lib/security/headers';

// Allow YouTube embeds on a specific page
const extendedCSP = extendCSP({
  'frame-src': ["'self'", 'https://www.youtube.com'],
});
```

## CORS (Cross-Origin Resource Sharing)

**Implemented in:** `lib/security/cors.ts`

Opt-in CORS for API routes that need cross-origin access.

### Usage

```typescript
import { withCORS, handlePreflight } from '@/lib/security/cors';

// Handle preflight requests
export async function OPTIONS(request: NextRequest) {
  return handlePreflight(request);
}

// Wrap handler with CORS
export const GET = withCORS(async (request: NextRequest) => {
  return Response.json({ data: 'example' });
});
```

### Configuration

```bash
# Environment variable for allowed origins
ALLOWED_ORIGINS=https://app.example.com,https://admin.example.com
```

In development, localhost variants are automatically allowed.

### Default Behavior

- **No CORS by default** - API routes are same-origin only
- **Opt-in per route** - Use `withCORS()` wrapper
- **Credentials supported** - Cookies work cross-origin when enabled

## Rate Limiting

**Implemented in:** `lib/security/rate-limit.ts`, `proxy.ts`

### Proxy-Level Rate Limiting

Applied automatically in middleware:

| Route Pattern               | Limiter        | Limit      |
| --------------------------- | -------------- | ---------- |
| `/api/v1/*`                 | `apiLimiter`   | 100/minute |
| `/api/v1/admin/*`           | `adminLimiter` | 30/minute  |
| `/api/auth/sign-in`         | `authLimiter`  | 5/minute   |
| `/api/auth/sign-up`         | `authLimiter`  | 5/minute   |
| `/api/auth/forgot-password` | `authLimiter`  | 5/minute   |
| `/api/auth/reset-password`  | `authLimiter`  | 5/minute   |

### Route-Level Rate Limiting

Additional limiters for specific endpoints:

```typescript
import { contactLimiter, getClientIP, createRateLimitResponse } from '@/lib/security';

export async function POST(request: NextRequest) {
  const clientIP = getClientIP(request);
  const result = contactLimiter.check(clientIP);

  if (!result.success) {
    return createRateLimitResponse(result);
  }

  // Handle request...
}
```

### Available Limiters

| Limiter                    | Limit         | Use Case                    |
| -------------------------- | ------------- | --------------------------- |
| `authLimiter`              | 5/minute      | Login, signup               |
| `apiLimiter`               | 100/minute    | General API                 |
| `adminLimiter`             | 30/minute     | Admin endpoints             |
| `contactLimiter`           | 5/hour        | Contact form                |
| `verificationEmailLimiter` | 3/15 minutes  | Email verification requests |
| `passwordResetLimiter`     | 3/15 minutes  | Password reset requests     |
| `uploadLimiter`            | 10/15 minutes | File uploads                |
| `inviteLimiter`            | 10/15 minutes | User invitations            |
| `acceptInviteLimiter`      | 5/15 minutes  | Accept invite attempts      |
| `cspReportLimiter`         | 20/minute     | CSP violation reports       |

### Rate Limit Headers

```
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 42
X-RateLimit-Reset: 1640995200
Retry-After: 60  (on 429 response)
```

## Request ID Tracing

**Implemented in:** `proxy.ts`, `lib/logging/request-id.ts`, `lib/logging/context.ts`

Every request gets a unique ID for distributed tracing:

```typescript
// In the proxy: an inbound ID is kept only if it looks like one
const requestId = acceptRequestId(request.headers.get('x-request-id')) ?? generateRequestId();
response.headers.set('x-request-id', requestId);
```

Use in error logging:

```typescript
import { logger } from '@/lib/logging';
import { getRequestId } from '@/lib/logging/context';

const requestLogger = logger.withContext({ requestId: await getRequestId() });
requestLogger.error('Request failed', error);
```

## Origin Validation (CSRF Protection)

**Implemented in:** `proxy.ts`

Additional CSRF protection for state-changing requests:

- Validates `Origin` header matches `Host` for POST/PUT/PATCH/DELETE
- Complements better-auth's CSRF token protection
- Returns 403 for cross-origin state-changing requests

## Content Type Guidelines

### JSON Response (Default)

```typescript
return Response.json({ success: true, data: {} });
// Content-Type: application/json; charset=utf-8
```

### File Download

```typescript
return new Response(buffer, {
  headers: {
    'Content-Type': 'application/pdf',
    'Content-Disposition': 'attachment; filename="report.pdf"',
  },
});
```

## Caching Guidelines

### The default is applied for you

Every JSON envelope response carries `Cache-Control: private, no-cache`. You do
not set it — `successResponse()` and `errorResponse()` in `lib/api/responses.ts`
apply `DEFAULT_CACHE_CONTROL`, and `checkConditional()` in `lib/api/etag.ts`
sends the same value on its 304 so the 200 and 304 on an endpoint agree.

Before this, nothing set a cache directive at all. A response carrying a
validator (an `ETag`, which several routes send) but no freshness information is
_heuristically cacheable_ — RFC 9111 §4.2.2 lets a shared cache store it and
invent an expiry.

**Why `no-cache` and not `no-store`.** `no-store` forbids the client keeping a
copy, which would defeat the conditional-GET path the ETags exist for.
`no-cache` lets the browser store and revalidate; `private` keeps shared caches
out of it entirely.

Routes that return a raw `Response` — SSE streams, file downloads, the Markdown
exports — never pass through the envelope and set their own headers.

### Tightening it, never loosening it

The default is spread _before_ caller headers, so a route can make it stricter.
Note the arity: `headers` goes in the **third** argument, because the second is
`meta`.

```typescript
// A response the browser must not keep at all.
return successResponse(data, undefined, {
  headers: { 'Cache-Control': 'no-store' },
});
```

**A `public` directive (or `s-maxage`) on an API response is not supported**
(#751), even for data that is the same for every caller. Two things make it
unsafe today:

- `checkConditional()` sends `DEFAULT_CACHE_CONTROL` on its 304, so the first
  revalidation turns a shared cache's entry back to `private`.
- `proxy.ts` sets the anonymous visitor cookie on a first visit's response,
  whatever the path. A shared cache that stored that response would replay the
  `Set-Cookie`, giving every later visitor the same visitor id.

Supporting public caching needs both changed together. Until then, serve
shared, cacheable data from a page or a static asset, not from `/api`.

## Related Documentation

- [API Endpoints](./endpoints.md) - API route implementation
- [API Examples](./examples.md) - Client implementation patterns
- [Security Overview](../security/overview.md) - Security architecture
