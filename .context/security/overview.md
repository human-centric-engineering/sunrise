# Security Overview

## Security Model

Sunrise implements **defense in depth** with multiple layers of protection from network to application code. This document covers general application security measures that apply across all features, not just authentication.

For authentication-specific security (password hashing, sessions, OAuth), see [Auth Security](../auth/security.md). For domain-specific privacy posture, see:

- [Conversation access — consent-gated cross-user access](./conversation-access.md) — admins see only what users explicitly share.
- [PII redaction at the capability layer](./pii-redaction.md) — write-time redaction so PII never enters the audit substrate raw.

## Security Utilities

All security utilities are located in `lib/security/`:

| File                       | Purpose                                                     |
| -------------------------- | ----------------------------------------------------------- |
| `constants.ts`             | Security constants (rate limits, CORS config)               |
| `rate-limit.ts`            | Sliding window rate limiter primitives + tier registry      |
| `rate-limit-policy.ts`     | Path-to-tier policy table (single source of truth)          |
| `rate-limit-middleware.ts` | Dispatcher (`applyRateLimit`) consumed by `proxy.ts`        |
| `rate-limit-stores/`       | Pluggable backing stores: memory (LRU, default) and Redis   |
| `headers.ts`               | CSP and security headers utilities                          |
| `sanitize.ts`              | XSS prevention and input sanitization                       |
| `cors.ts`                  | CORS configuration and utilities                            |
| `ip.ts`                    | Client IP extraction with validation                        |
| `redact.ts`                | PII redaction primitives ([details](./pii-redaction.md))    |
| `safe-url.ts`              | SSRF guard for admin-settable outbound URLs                 |
| `sealed-secrets.ts`        | Sealing stored credentials ([details](./sealed-secrets.md)) |
| `sealed-stores.ts`         | Where sealed values live; the reseal walk                   |
| `index.ts`                 | Module exports                                              |

The project-root `proxy.ts` (Next.js 16's renamed middleware) wires `applyRateLimit` into the request lifecycle. See [Rate Limiting](./rate-limiting.md) for the layered model.

## Security Headers

**Implementation**: `lib/security/headers.ts`

All security headers are managed through the `setSecurityHeaders()` function, called in `proxy.ts` for every response.

```typescript
import { setSecurityHeaders } from '@/lib/security/headers';

// In proxy.ts
const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
const requestHeaders = new Headers(request.headers);
requestHeaders.set('x-nonce', nonce);
const response = NextResponse.next({ request: { headers: requestHeaders } });
setSecurityHeaders(response, nonce);
```

**Headers Applied**:

| Header                      | Value                                                   | Purpose                       |
| --------------------------- | ------------------------------------------------------- | ----------------------------- |
| `Content-Security-Policy`   | Environment-specific                                    | XSS prevention                |
| `X-Frame-Options`           | `DENY` (omitted on a page a fork lets sites frame)      | Clickjacking prevention       |
| `X-Content-Type-Options`    | `nosniff`                                               | MIME type sniffing prevention |
| `Referrer-Policy`           | `strict-origin-when-cross-origin`                       | Referrer leakage control      |
| `Permissions-Policy`        | `geolocation=(), microphone=(self), camera=()`          | Feature restriction           |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` (production only) | HTTPS enforcement             |

**Deprecated Headers**:

- ❌ `X-XSS-Protection` - Removed. Deprecated by browsers, replaced by CSP.

**Permissions-Policy notes**:

- `microphone=(self)` lets the admin app call `getUserMedia({ audio: true })` for voice input on first-party origins; `geolocation=()` and `camera=()` remain fully denied.
- The embed widget mounts on partner sites via `<script>` injection and inherits the **parent site's** `Permissions-Policy`. Sunrise cannot override it from the script payload — partner sites must allow microphone access in their own policy (and iframe embedders need `allow="microphone"` on the iframe element).

## Content Security Policy (CSP)

**Location**: `lib/security/headers.ts`

CSP is implemented with environment-specific policies to balance security with development experience.

### Development CSP

Permissive policy for HMR/Fast Refresh:

```
default-src 'self';
script-src 'self' 'unsafe-eval' 'unsafe-inline';
style-src 'self' 'unsafe-inline';
img-src 'self' data: https: blob:;
media-src 'self' blob:;
font-src 'self' data:;
connect-src 'self' webpack://* ws://localhost:* wss://localhost:*;
worker-src 'self' blob:;
frame-src 'self';
frame-ancestors 'none';
form-action 'self';
base-uri 'self';
object-src 'none';
```

### Production CSP

Strict policy with violation reporting. `script-src` is extended per-request with a nonce:

```
default-src 'self';
script-src 'self' 'nonce-{per-request-nonce}';
style-src 'self' 'unsafe-inline';
img-src 'self' data: https: blob:;
media-src 'self' blob:;
font-src 'self' data:;
connect-src 'self';
worker-src 'self' blob:;
frame-src 'self';
frame-ancestors 'none';
form-action 'self';
base-uri 'self';
object-src 'none';
upgrade-insecure-requests;
report-uri /api/csp-report;
```

The nonce is generated in `proxy.ts` per request and forwarded via the `x-nonce` request header. The base `PRODUCTION_CSP` config defines `script-src 'self'`; `getCSPConfig(nonce)` appends `'nonce-{nonce}'` at runtime.

### Invariant: production `script-src` never allows `eval`

Development allows `'unsafe-eval'` because hot reload needs it. Production does not, and must not. So a client chunk that calls `eval` or `new Function` works in development and in tests, then fails **only in production**, with a CSP report (`blockedUri: eval` at `/api/csp-report`) from whatever page loads it.

**Fix the import, never the policy.** Adding `'unsafe-eval'` back to `PRODUCTION_CSP` lets any injected script run arbitrary code, which is most of what the policy is for. The nonce does not help here: it allows tagged inline scripts, not `eval`. A fork cannot add it either: `lib/app/csp.ts` accepts only `https://` origins, and drops a keyword with a warning.

Two tests hold this, both on the built header rather than the config object, since a regression can come in while the string is assembled: `tests/unit/lib/security/headers.test.ts` ("never allows eval in the production header", with and without a nonce) and `headers-app-csp.test.ts` (a fork listing `'unsafe-eval'`).

**Usual sources:**

- A client module that imports, however indirectly, a Node-only library or Node core (`crypto`, `vm`). The bundler substitutes browser shims, and `vm-browserify` implements `runInThisContext` with `eval`.
- A library whose browser build compiles code with `new Function` (some spreadsheet, template and schema libraries do), reached through a shared barrel file.

**Find the chunk.** Run `npx next analyze` (Next's Turbopack bundle analyser; Sunrise builds with Turbopack). Filter to the client environment and the affected route, then click a module to see the import chain that pulled it in. `npx next analyze --output` writes the analysis to `.next/diagnostics/analyze` instead of serving it. For a quick check after a production build, `grep -l -E "eval\(|new Function" .next/static/chunks/*.js` names the chunks. `@next/bundle-analyzer` does not apply: it is a webpack plugin.

**Fence it off.** Put `import 'server-only'` at the top of a module that must never reach the browser. The Next build then fails the moment a client graph imports it, so the silent production-only break becomes a build error. Unit tests still import the module: `vitest.config.ts` aliases `server-only` to an empty stub (`tests/mocks/server-only.ts`), and the guarantee lives in the build. On client surfaces, import from the module directly rather than through a barrel, so a barrel never re-exports server code into a client bundle.

### CSP Usage

```typescript
import { getCSP, getCSPConfig, extendCSP, buildCSP } from '@/lib/security/headers';

// Get CSP string with nonce (used by proxy middleware)
const csp = getCSP(nonce);

// Get raw CSP config with nonce
const config = getCSPConfig(nonce);

// Extend base CSP with additional directives
const extendedCSP = extendCSP({
  'img-src': ['https://cdn.example.com'],
  'connect-src': ['https://api.analytics.com'],
});

// Build CSP string from config object
const csp = buildCSP(customConfig);
```

> **Note**: `extendCSP()` is available for routes needing additional CSP permissions (e.g., embedding YouTube videos). Base CSP is applied automatically via `setSecurityHeaders()`.

### Third-party hosts — the `lib/app/csp.ts` seam

`frame-src`, `script-src`, `connect-src` and `media-src` are fixed by the
platform tables above. A fork that legitimately needs a third-party host — an
embedded video, a vendor's bot check, externally hosted audio — declares it in
**`lib/app/csp.ts`** instead of editing this security-sensitive platform file:

```typescript
// lib/app/csp.ts — fork-owned scaffold, every list empty in vanilla Sunrise
export const appScriptSrc: string[] = ['https://challenges.cloudflare.com'];
export const appConnectSrc: string[] = [];
export const appMediaSrc: string[] = ['https://media.example.com'];
export const appFrameSrc: string[] = [
  'https://www.youtube-nocookie.com',
  'https://player.vimeo.com',
  'https://challenges.cloudflare.com',
];
```

| List            | Directive     | Lets the browser…                              |
| --------------- | ------------- | ---------------------------------------------- |
| `appFrameSrc`   | `frame-src`   | show pages from these hosts in an iframe       |
| `appScriptSrc`  | `script-src`  | run scripts served from these hosts            |
| `appConnectSrc` | `connect-src` | send fetch, XHR and WebSocket requests to them |
| `appMediaSrc`   | `media-src`   | play `<audio>` and `<video>` from these hosts  |

`getCSPConfig()` folds each list into its directive for both the dev and prod
policy, after the platform's own values, so the global CSP `setSecurityHeaders()`
sets already carries them — no per-route `extendCSP()` needed. Because the
additions land in `getCSPConfig()` and not only in the header string, code that
asks the policy whether a host is allowed (a widget that stays off until the CSP
lets it load) gets the same answer the browser does.

**Only exact `https://` origins are accepted** — optionally a port in 1–65535,
and, in every list but `appScriptSrc`, a left-most wildcard
(`https://*.example.com`). A bare `*`, a `data:` scheme, a path, a CSP keyword,
or anything containing whitespace or `;` is **dropped and logged at warn** at
module load, because these values are spliced into a response header. A
repeated origin is listed once, including one an analytics provider also adds.

Keep each list exactly as broad as the feature:

- **`appFrameSrc`.** The safety argument that makes an allowlist acceptable is
  that the fork's resolver only ever builds iframe `src`s on these hosts, from a
  **validated id** — never from an admin's raw input — so a hostile stored value
  resolves to `null` (no iframe) upstream of the CSP ever mattering. Prefer the
  privacy-preserving host where one exists (`youtube-nocookie.com` over
  `youtube.com`).
- **`appScriptSrc` is the strongest grant.** A script from a listed host runs
  with the app's full privileges, so name the vendor's exact script host. A
  wildcard is refused in this list: `*.` over a domain where others can publish
  (`*.github.io`, `*.vercel.app`) would let anyone who can publish there run
  code in your pages.
- **`appConnectSrc`.** Production keeps `connect-src` at `'self'` so client code
  cannot send data off-site; outbound calls go through server routes, which need
  no entry here. Add only the endpoints a third-party script must reach from the
  browser.

A widget often needs more than one list. Cloudflare Turnstile loads a script and
renders its challenge in an iframe, so it needs its host in both `appScriptSrc`
and `appFrameSrc`.

### Letting named sites frame a page — the `frame-ancestors` seam

Every response refuses framing: `frame-ancestors 'none'` in the CSP and
`X-Frame-Options: DENY`, from both `setSecurityHeaders()` and a blanket rule in
`next.config.js`. A fork that needs one family of pages to run inside a frame on
a customer's own site (an embeddable form, a booking widget, a questionnaire)
fills two fork-owned files, and nothing changes for an install that fills
neither:

```json
// lib/app/frameable-paths.json — ships []
["/embed/"]
```

```typescript
// lib/app/frame-ancestors.ts — ships answering [] for every request
export async function resolveAppFrameAncestors(request: Request): Promise<string[]> {
  const widgetId = new URL(request.url).pathname.split('/')[2];
  return getAllowedEmbedOrigins(widgetId); // your lookup, cached
}
```

- **The path list says which pages can be framed at all.** Only plain
  `/segment/` prefixes are accepted; anything else is ignored. Both
  `next.config.js` and `proxy.ts` read it through one helper
  (`lib/security/frame-deny-source.cjs`), so they agree. `next.config.js` leaves
  the listed prefixes out of its static `X-Frame-Options: DENY`, a header the
  proxy could not remove per request. (A `has`/`missing` condition on a header
  the proxy sets does not work instead: `next.config` headers match the
  browser's original request, not the proxy's, and a client can send that
  header itself.) Listing a prefix frames nothing by itself — the proxy still
  sends `DENY` there unless the resolver answers.
- **It is told the org the platform resolved**, as a second argument
  (§140 t-1138): `{ orgId, hostKind }` (`ResolvedRequestOrg`,
  `lib/tenancy/host-routing.ts`). `orgId` is an org subdomain's org, else the
  fork's tenant resolver's answer, else `null`. Read the org from there,
  never from `request`: those are the inbound headers, whatever the client
  sent. The scaffold ships with one parameter; add
  `context: ResolvedRequestOrg` to yours when you answer per org.
- **The resolver decides per request, under a listed prefix only.** `proxy.ts`
  awaits it for a request whose path starts with a listed prefix (exact case),
  and never calls it for any other path, then calls
  `setSecurityHeaders(response, nonce, { frameAncestors })`. A non-empty answer
  replaces `frame-ancestors 'none'` with those origins and removes
  `X-Frame-Options` for that response, because that header cannot name a site
  (`ALLOW-FROM` is obsolete). `[]`, or a resolver that throws (logged at error),
  leaves the response refused.
- **Origins are held to the narrowest shape**: exact `https://host[:port]`
  (port 1–65535), no wildcard and no path, because the answer is often stored
  data (the sites a customer named). Outside production `http://localhost[:port]`
  is accepted too, so an embed can be tried locally. Anything else — including
  an answer that is not an array, or a non-string entry — is dropped, and each
  bad value is logged at warn once per process, not on every request.
- **Keep the resolver cheap.** It runs on every request under a listed prefix,
  and a slow answer holds that page up, so cache whatever needs I/O.

Three consequences to design for:

- **A framed page usually gets no session cookie.** The session cookie is
  `SameSite=Lax`, which the browser does not send inside a frame on another
  site. Frame pages that work signed out. A parent on the app's own registrable
  domain (`https://customer.app.com` framing `app.com`) is same-site and does
  get the cookie.
- **Image-like paths on a listed prefix get no framing header.** The proxy's
  matcher skips `_next/static`, `_next/image`, `favicon.ico` and paths ending in an image extension,
  and the listed prefix is out of `next.config.js`'s rule. Harmless for images;
  keep page routes under a framable prefix from ending in one of those
  extensions.
- **The proxy's early replies carry no framing header on a listed prefix.** The
  403 from the origin check, the 429 from the rate limiter and the auth
  redirects return before `setSecurityHeaders()` runs, and the listed prefix is
  out of `next.config.js`'s rule. They are JSON bodies and redirects, with
  nothing to click, so this is accepted rather than patched; revisit it if a
  listed path ever returns an interactive early response.

nginx (`nginx.conf`) sets no `X-Frame-Options` of its own: the app's is the only
one, so a framable page is not refused by a proxy in front of it.

### Analytics CSP Auto-Configuration

When analytics providers are configured via environment variables, their domains are automatically added to CSP:

| Provider  | Env Variable                     | Domains Added                               |
| --------- | -------------------------------- | ------------------------------------------- |
| PostHog   | `NEXT_PUBLIC_POSTHOG_KEY`        | Host + assets CDN (script-src, connect-src) |
| GA4       | `NEXT_PUBLIC_GA4_MEASUREMENT_ID` | googletagmanager.com, google-analytics.com  |
| Plausible | `NEXT_PUBLIC_PLAUSIBLE_DOMAIN`   | Configured host (script-src, connect-src)   |

This is handled by `getAnalyticsCSPDomains()` in `lib/security/headers.ts`.

### CSP Violation Reporting

Production CSP includes `report-uri /api/csp-report` which logs violations:

```typescript
// app/api/csp-report/route.ts
export async function POST(request: Request) {
  const report = await request.json();
  logger.warn('CSP Violation', { report });
  return new Response(null, { status: 204 });
}
```

## Rate Limiting

**Implementation**: `lib/security/rate-limit-policy.ts`, `lib/security/rate-limit-middleware.ts`, `lib/security/rate-limit.ts`, `lib/security/rate-limit-stores/`

Section caps (admin / orchestration / api / auth) are enforced centrally in `proxy.ts` via a declarative policy table — every `/api/**` request consults it. Per-flow tighter caps (chat, audio, image, contact, upload, etc.) layer additively inside route handlers.

**Don't call section limiters from route handlers.** The middleware already did. The redundant call would double-count against the same bucket. Per-flow sub-caps are the only rate-limit work handlers should do.

See [Rate Limiting](./rate-limiting.md) for the full reference: the 9-rule policy table, four key strategies (`ip`, `session-user`, `api-key`, `embed-token`), the per-flow sub-cap catalogue, env-var overrides, the `RATE_LIMIT_BYPASS` test escape hatch, and the async/Redis variants for distributed deployments.

## Client IP Extraction

**Implementation**: `lib/security/ip.ts`

Extracts client IP addresses from requests for rate limiting and security logging.

### Functions

```typescript
import { getClientIP, isValidIP } from '@/lib/security/ip';

// Extract client IP from request (checks X-Forwarded-For, X-Real-IP)
const clientIP = getClientIP(request);

// Validate IP format (prevents arbitrary strings as rate limit keys)
if (isValidIP(headerValue)) {
  // Safe to use as rate limit key
}
```

### IP Header Priority

1. `X-Forwarded-For` (first IP in comma-separated list)
2. `X-Real-IP`
3. Fallback: `127.0.0.1`

**Fallback Behavior**: When no valid IP is found in headers, returns `127.0.0.1`. This ensures rate limiting works in development and prevents errors when running without a reverse proxy.

### Security Considerations

- **IP Validation**: Prevents arbitrary strings from being used as rate limit keys
- **Proxy Trust**: In production, ensure your reverse proxy (nginx, Cloudflare) strips and re-sets `X-Forwarded-For` to prevent client spoofing

## CORS Configuration

**Implementation**: `lib/security/cors.ts`

Secure by default, configurable for external access.

### Default Behavior

- **Production**: Same-origin only unless `ALLOWED_ORIGINS` is set
- **Development**: Automatically allows `http://localhost:3000`, `http://localhost:3001`, and `http://127.0.0.1:3000`

### Configuration

```bash
# .env - Leave unset for same-origin only (most secure)
# Set to enable CORS for specific domains:
ALLOWED_ORIGINS=https://app.example.com,https://mobile.example.com
```

### Usage in API Routes

```typescript
// Option 1: HOC wrapper
import { withCORS, handlePreflight } from '@/lib/security/cors';

export async function OPTIONS(request: NextRequest) {
  return handlePreflight(request);
}

export const POST = withCORS(async (request: NextRequest) => {
  return Response.json({ data: 'example' });
});

// Option 2: Create all handlers at once
import { createCORSHandlers } from '@/lib/security/cors';

const handlers = createCORSHandlers({
  GET: async (request) => Response.json({ data: 'example' }),
  POST: async (request) => Response.json({ created: true }),
});

export const { GET, POST, OPTIONS } = handlers;
```

> **Note**: These utilities are available for routes requiring cross-origin access. Currently, most API routes use same-origin requests and don't require explicit CORS handling.

### Custom Options

```typescript
const customOptions: CORSOptions = {
  origin: ['https://specific.com'],
  methods: ['GET', 'POST'],
  credentials: true,
  maxAge: 86400,
  allowedHeaders: ['Content-Type', 'Authorization'],
  exposedHeaders: ['X-Request-ID'],
};

export const POST = withCORS(handler, customOptions);

// Check origin manually
import { isOriginAllowed, setCORSHeaders } from '@/lib/security/cors';

if (isOriginAllowed(origin, ['https://trusted.com'])) {
  setCORSHeaders(response, request);
}
```

## Input Sanitization

**Implementation**: `lib/security/sanitize.ts`

Defense-in-depth against XSS attacks, complementing CSP headers.

### Available Functions

```typescript
import {
  escapeHtml,
  stripHtml,
  sanitizeUrl,
  sanitizeRedirectUrl,
  sanitizeObject,
  sanitizeFilename,
} from '@/lib/security/sanitize';
```

### Function Reference

| Function                | Purpose                       | Example                                                            |
| ----------------------- | ----------------------------- | ------------------------------------------------------------------ |
| `escapeHtml()`          | HTML entity encoding          | `<script>` → `&lt;script&gt;`                                      |
| `stripHtml()`           | Remove all HTML tags          | `<p>Hello</p>` → `Hello`                                           |
| `sanitizeUrl()`         | Block dangerous protocols     | `javascript:...` → `''`                                            |
| `sanitizeRedirectUrl()` | Prevent open redirects        | External URLs → `/`                                                |
| `sanitizeObject()`      | Recursive object sanitization | Escapes all string values                                          |
| `sanitizeFilename()`    | Prevent path traversal        | `../etc/passwd` → `etc_passwd`                                     |
| `safeCallbackUrl()`     | Safe relative URL extraction  | External URLs → fallback, unless on a passed allowed origin (§140) |

### Examples

```typescript
// HTML escaping (for displaying user content)
const safe = escapeHtml('<script>alert("xss")</script>');
// Result: '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'

// URL sanitization
sanitizeUrl('javascript:alert(1)'); // Returns ''
sanitizeUrl('https://example.com'); // Returns 'https://example.com'

// Redirect sanitization
const baseUrl = 'https://app.example.com';
sanitizeRedirectUrl('https://evil.com', baseUrl); // Returns '/'
sanitizeRedirectUrl('/dashboard', baseUrl); // Returns '/dashboard'

// Filename sanitization
sanitizeFilename('../../../etc/passwd'); // Returns 'etc_passwd'
```

## SSRF Guard for Outbound URLs

**Implementation**: `lib/security/safe-url.ts`

Used at every point where the application accepts an outbound HTTP target from persisted data or user input — most importantly `AiProviderConfig.baseUrl`, which an admin can set and which the LLM provider factory then fetches from server-side.

```typescript
import { checkSafeProviderUrl, isSafeProviderUrl } from '@/lib/security/safe-url';

const result = checkSafeProviderUrl(baseUrl, { allowLoopback: isLocal });
if (!result.ok) {
  // result.reason: 'invalid_url' | 'disallowed_scheme' | 'blocked_host' | 'private_ip' | 'loopback_not_allowed'
}
```

**Blocks by default:**

- Non-`http(s)` schemes (`file:`, `gopher:`, `javascript:`, `data:`, etc.)
- Cloud metadata endpoints (`169.254.169.254`, `metadata.google.internal`, `metadata.goog`, `100.100.100.200`, `fd00:ec2::254`)
- Unspecified address (`0.0.0.0`, `::`)
- RFC1918 (`10/8`, `172.16/12`, `192.168/16`) and CGNAT (`100.64/10`)
- Link-local (`169.254/16`, IPv6 `fe80::/10`)
- IPv6 unique local (`fc00::/7`)
- Loopback (`localhost`, `127.0.0.1`, `::1`, `host.docker.internal`) **unless** `allowLoopback: true`

Private / metadata ranges stay blocked even with `allowLoopback: true` — local model servers run on loopback, not on the LAN.

**Wire it at two layers** whenever a persisted URL becomes an outbound fetch:

1. **Schema validation** — `.superRefine()` at the Zod layer so writes are rejected up front. See `providerConfigSchema` in `lib/validations/orchestration.ts` for the pattern.
2. **Build-time re-check** — re-validate at the point of use (before the fetch SDK is constructed) to catch PATCH merges, seed scripts, and direct DB writes that bypassed the schema. See `buildProviderFromConfig` in `lib/orchestration/llm/provider-manager.ts`.

**Error-oracle suppression.** Any route that performs an outbound fetch against an admin-settable URL and surfaces the result must strip raw SDK / fetch error messages from the response. Forwarding the verbatim error turns the endpoint into a blind-SSRF port scanner (ECONNREFUSED vs. TLS error vs. 404 vs. timeout all leak information about the target). Log the real error server-side, return a generic code to the client. See `app/api/v1/admin/orchestration/providers/[id]/test/route.ts` and `.../models/route.ts` for the canonical pattern.

**Limitation — by design:** no DNS resolution. Defending against DNS rebinding would require pinning the resolved IP through the subsequent fetch, which the OpenAI / Anthropic SDKs don't expose. The build-time re-check narrows the rebinding window but does not close it.

**Where a customer chooses the URL, the resolved address is checked too (§111 t-811).** At `multi` an org OWNER/ADMIN sets the URL for a knowledge URL import, a webhook subscription and its test, an event hook's action (#1371), and the outbound calls of their workflows and agents (bound to `ORCHESTRATION_ALLOWED_HOSTS`, which is install-wide), and the operator's network is not theirs to reach. A fetch made for a customer org connects through `withOutboundDispatcher()` (`lib/security/safe-dispatcher.ts`). That is an undici `Agent` whose `lookup` resolves the host, refuses if any address it resolved to is loopback, link-local, private, CGNAT or unique-local (`checkSafeAddress()`), and connects to the address it checked. Because the check runs at connect time, DNS rebinding and redirect hops are covered as well. The install org, a system scope and `single` installs connect as before; a call stack with no tenant context at `multi` is pinned. The refusal names the host, never the address; for a customer org a refused host and a missing one read the same (`describeOutboundFailure`), and a webhook delivery refused this way is terminal. `executeHttpRequest` has no URL check before the fetch, and an IP literal is never looked up, so for a customer org it refuses an allowlisted literal the address rules refuse (`literalHostRefusedHere`). Both checks unwrap the IPv4 address inside NAT64 (`64:ff9b::/96`) and 6to4 (`2002::/16`) addresses, and a trailing dot no longer slips a denylisted name past the URL check (`metadata.google.internal.`).

## Input Validation

**Implementation**: Zod schemas in `lib/validations/`

All user input is validated using Zod schemas before processing.

```typescript
import { z } from 'zod';

// Always validate in API routes
export async function POST(request: Request) {
  const body = await request.json();

  try {
    const validatedData = schema.parse(body);
    // Continue with validated data
  } catch (error) {
    if (error instanceof z.ZodError) {
      return Response.json(
        { success: false, error: { message: 'Validation failed', details: error.errors } },
        { status: 400 }
      );
    }
  }
}
```

**Protection Against**:

- SQL Injection: Prisma uses parameterized queries, Zod validates types
- XSS: React auto-escapes + CSP headers + sanitization utilities
- NoSQL Injection: Type validation prevents malicious operators
- Buffer Overflow: Max length limits prevent memory exhaustion

## Supply-Chain Security

CI scans dependencies, code, and git history on every push and PR to `main` (plus a weekly cron). All four layers are zero-config for forks — no secrets, and they work on org-owned repos.

| Layer              | Workflow / file                           | What it does                                                                                 |
| ------------------ | ----------------------------------------- | -------------------------------------------------------------------------------------------- |
| Dependency updates | `.github/dependabot.yml`                  | Weekly npm + GitHub Actions version-update PRs; minor/patch grouped, majors individual       |
| Dependency gate    | `.github/workflows/dependency-review.yml` | Fails a PR that adds a dependency with a known **high+** vulnerability; license advisory     |
| SAST               | `.github/workflows/codeql.yml`            | CodeQL static analysis (JS/TS, `build-mode: none`); findings in **Security → Code scanning** |
| Secret scanning    | `.github/workflows/secret-scan.yml`       | TruffleHog scans the diff (PR) and full history (cron); fails on a committed credential      |
| Standing audit     | `.github/workflows/dependency-audit.yml`  | Weekly: `npm audit` on the tree as it stands, plus an absolute `libc` completeness check     |

#### Responding to a finding you cannot simply fix

The audit job fails only on advisories with a fix published, so a red job means
_something is installable today_. When that fix cannot be taken — it breaks a
feature, or the parent declared its range for a reason — work down this ladder
rather than reaching for the off switch:

1. **Check the incompatibility is real.** npm reports a "fix available" for
   patch bumps too; confirm before designing around it.
2. **Add a `package.json` `overrides` entry.** This is the primary remedy for
   the grandparent-pin shape the job exists to catch, and it is a _fix_, not a
   suppression: it forces the patched transitive past the parent's declared
   range, so the tree genuinely changes and the finding clears honestly. It
   would have resolved the `ws@8.20.1` case, where `engine.io` and
   `socket.io-adapter` both declared `ws: ~8.20.1`. Sunrise's current overrides,
   and why each is kept, are in `package.json`'s `overrideReasons`.

   Adding one is deliberately not quiet: `hasRisk()` in
   `scripts/ci/lockfile-diff.ts` fails `check:lockfile` on an `overrides` change
   whose reason did not arrive with it, so it lands as a reviewed decision on a
   PR. Write the reason into `package.json`'s `overrideReasons` block, keyed by
   the same package name, in the same diff. That gate exists because an override
   forces a package past a range its dependents declared, which can break the
   dependent — test the affected path before merging one.

   **Removing one is the direction to be careful about**, and the rule is
   symmetric for it: deleting an override means deleting its reason too, so the
   diff shows a reviewer exactly which protection is being dropped. An override
   that silently disappears while resolving a `package.json` merge conflict is
   the realistic way a patched transitive walks back to a vulnerable version —
   and `dependency-review`, which would otherwise catch that, is skipped on
   private repos.

   Removing one is exactly as much of a decision as adding it was, which is why
   the reason is required to move in either direction rather than only on the
   way in.

3. **If overriding genuinely breaks things**, there is no good option today.
   `--report` drops gating entirely and `--floor` drops a whole severity; both
   throw away the whole signal to silence one finding. The intended answer is a
   suppression keyed on advisory id, package, version, reason and an **expiry
   date**, and it is deliberately unbuilt until the first time a fixable
   finding is consciously declined — see the "case this does NOT cover" section
   in `scripts/ci/audit-advisories.ts`.

What not to do is leave it red indefinitely. The job's whole design rests on a
red meaning something, and a standing red trains people to stop looking.

**Why a standing audit as well as the dependency gate:** `dependency-review` diffs a PR, so it gates what a PR _adds_ and goes green forever once a vulnerable version is on `main`. Dependabot does watch the tree, but has no package to bump when the fix lives in a **grandparent** — `ws@8.20.1` sat behind two packages declaring `ws: ~8.20.1`, neither vulnerable, so no PR was ever raised and the alert stayed open for seven weeks (#538, #549). The audit job fails only on findings that are actionable today (high+ with a non-major fix) and reports the rest, so an advisory nobody can clear does not red-line the board permanently. Unlike CodeQL and dependency-review it needs no Advanced Security, so it runs on private forks too.

**TruffleHog over gitleaks-action:** gitleaks-action requires a paid licence for org-owned repos; TruffleHog is free for everyone, so forks inherit it unchanged.

**Two settings live outside these files — enable them per repo:**

1. **Settings → Code security → Dependabot security updates** — the vulnerability-driven PRs. The version-update config in `dependabot.yml` does not enable them.
2. After the first green run, add **Analyze (javascript-typescript)**, **Dependency Review**, and **TruffleHog** as required status checks in branch protection. They run on every PR and always report, so requiring them directly is safe — unlike `ci.yml`'s skippable `Validate` / `Docker Build` jobs, which is why `CI Status` is the aggregate gate there.

## Security Checklist

### Headers & Policies

- [x] Content-Security-Policy with environment-specific policies
- [x] Security headers set in proxy (`lib/security/headers.ts`)
- [x] HTTPS enforced in production (HSTS header)
- [x] X-Frame-Options set to DENY (except a page a fork's `lib/app/frame-ancestors.ts` names sites for)
- [x] Permissions-Policy restricts browser features

### API Protection

- [x] Rate limiting on API endpoints — section caps via `lib/security/rate-limit-policy.ts` (applied by `proxy.ts`); per-flow caps via dedicated limiters in `lib/security/rate-limit.ts`
- [x] CORS configuration (`lib/security/cors.ts`)
- [x] Input validation on all user inputs (Zod schemas)
- [x] Input sanitization utilities (`lib/security/sanitize.ts`)

### Data Protection

- [x] Prisma prevents SQL injection (parameterized queries)
- [x] Sensitive errors don't leak information
- [x] Database uses connection pooling with limits

### Maintenance

- [x] Automated dependency updates + vulnerability scanning in CI (see [Supply-Chain Security](#supply-chain-security))
- [ ] CSP violation monitoring (check `/api/csp-report` logs)

## Decision History

### Rate Limiting: Centralised Policy Table + Middleware Dispatch

**Decision**: Every rate-limit decision flows from a single declarative policy table at `lib/security/rate-limit-policy.ts`; the dispatcher (`applyRateLimit`) is called once from `proxy.ts` for every API request. Route handlers do not call section limiters.

**Rationale**: a starter template that asks every developer to remember `{ rateLimit: '…' }` on every new route will eventually ship a route without it. The policy table makes the right thing the default — every new `/api/v1/**` route inherits 100/min keyed on session-user with zero handler work. Reviewing rate-limit policy = reading one file.

**Rejected alternative**: a `{ rateLimit: 'tier' }` option on `withAdminAuth`. Wrapper-as-discipline is the foot-gun this design avoids — annotations get forgotten and policy scatters across 100+ handler files. Reverted before landing (commit `b4008770`).

**Trade-off**: one extra proxy hop per request to consult the policy table and resolve the key. Negligible — the lookup is a regex test against ≤ 10 rules; session resolution piggybacks on the auth call the handler would make anyway.

Per-flow sub-caps (chat, audio, image, contact, upload, etc.) still live in handlers because they're tighter per-operation protection layered on top of the section cap, not the section cap itself.

See [Rate Limiting](./rate-limiting.md) for the full reference.

### Rate Limiting: Pluggable Store Architecture

**Decision**: Pluggable `RateLimitStore` interface with memory (default) and Redis adapters
**Implementation**: `lib/security/rate-limit-stores/`

```
lib/security/rate-limit-stores/
├── types.ts    # RateLimitStore interface
├── memory.ts   # MemoryRateLimitStore — LRU cache (default)
├── redis.ts    # RedisRateLimitStore — Redis sorted sets (optional)
└── index.ts    # Factory: getStore(), reads RATE_LIMIT_STORE env var
```

**Configuration:**

| Env var            | Values            | Default  | Description                            |
| ------------------ | ----------------- | -------- | -------------------------------------- |
| `RATE_LIMIT_STORE` | `memory`, `redis` | `memory` | Which backing store to use             |
| `REDIS_URL`        | Redis connection  | —        | Required when `RATE_LIMIT_STORE=redis` |

**`RateLimitStore` interface:**

```typescript
interface RateLimitStore {
  increment(key: string, windowMs: number): Promise<{ count: number; resetAt: number }>;
  reset(key: string): Promise<void>;
  peek(key: string, windowMs: number): Promise<{ count: number; resetAt: number } | null>;
}
```

**Memory store** — `MemoryRateLimitStore`: uses `lru-cache` with per-key timestamp arrays. Suitable for single-server deployments. Limits reset on server restart.

**Redis store** — `RedisRateLimitStore`: uses Redis sorted sets with Lua scripts for atomic increment-and-expire. Each request gets a unique member (`timestamp:pid-counter`) to prevent dedup under concurrency. Requires `ioredis` (optional peer dependency). Connection is initialized asynchronously with an awaitable promise to avoid startup races.

If `RATE_LIMIT_STORE=redis` but `REDIS_URL` is unset, falls back to memory with a warning log.

**Async vs sync limiters.** Only the async store-backed limiter factories (`createAsyncRateLimiter`, `createAsyncDynamicLimiter`) read from the configured store. The default sync limiters used by the policy table and per-flow caps run on their own in-process LRU caches — switch to the async variants when moving to multi-region deployments. See [Rate Limiting → Distributed Deployments](./rate-limiting.md#distributed-deployments).

### CSP: unsafe-inline for Styles

**Decision**: Allow `'unsafe-inline'` for `style-src`
**Rationale**:

- Required for Tailwind CSS utility classes
- Next.js injects inline styles for certain features

**Trade-offs**: Slightly reduced XSS protection for styles

### CSP: Per-Request Nonce for script-src

**Decision**: Generate a per-request nonce in `proxy.ts` and add `'nonce-{nonce}'` to `script-src` in production
**Rationale**:

- Eliminates the need for `'unsafe-inline'` in `script-src`
- Next.js injects inline hydration scripts that must be allowed; a nonce permits them without opening the door to all inline scripts
- Nonce approach is more secure than `'unsafe-inline'` or hash-based allowlisting (hashes must be recomputed on every build)

**Trade-offs**:

- Root layout must be an `async` server component to read the `x-nonce` request header via `headers()`
- `suppressHydrationWarning` is required on nonced `<script>` tags — browsers remove the `nonce` attribute from the DOM after reading it, causing a React hydration mismatch if not suppressed

### X-Frame-Options: DENY

**Decision**: Use `DENY` for maximum clickjacking protection, except on a page a
fork has chosen to let named sites frame
**Rationale**:

- Prevents all framing, including same-origin
- Matches CSP `frame-ancestors: 'none'` for consistent policy
- Sunrise itself frames none of its pages. A fork that embeds one family of its
  pages on customers' sites names the sites per request
  (`lib/app/frame-ancestors.ts`); that response carries `frame-ancestors` with
  those origins and no `X-Frame-Options`, since the header cannot name a site

**Trade-offs**: Cannot embed app pages in same-origin iframes unless a fork's
resolver names the app's own origin for them

## TypeScript Types

Available type exports from `@/lib/security`:

| Type                      | Description                                                                             |
| ------------------------- | --------------------------------------------------------------------------------------- |
| `RateLimitOptions`        | Configuration for `createRateLimiter()`                                                 |
| `RateLimitResult`         | Return value from `limiter.check()`                                                     |
| `RateLimiter`             | Sync rate limiter instance interface                                                    |
| `AsyncRateLimiter`        | Async store-backed rate limiter instance interface                                      |
| `DynamicRateLimiter`      | Dynamic (per-token RPM) sync rate limiter                                               |
| `AsyncDynamicRateLimiter` | Dynamic (per-token RPM) async rate limiter                                              |
| `RateLimitTier`           | Section-tier union (`'admin' \| 'orchestration' \| 'api' \| 'auth'`)                    |
| `RateLimitKey`            | Caller-identification strategy (`'ip' \| 'session-user' \| 'api-key' \| 'embed-token'`) |
| `RateLimitRule`           | One rule in `RATE_LIMIT_POLICY`                                                         |
| `CSPConfig`               | CSP directive configuration object                                                      |
| `CORSOptions`             | CORS configuration options                                                              |
| `SafeUrlCheckOptions`     | Options for `checkSafeProviderUrl()`                                                    |
| `SafeUrlCheckResult`      | Discriminated-union return shape from `checkSafeProviderUrl()`                          |

## Related Documentation

- [Rate Limiting](./rate-limiting.md) - Policy table, dispatcher, key strategies, per-flow caps
- [Security Gotchas](./gotchas.md) - Anti-patterns and the right way to use each primitive
- [Auth Security](../auth/security.md) - Authentication-specific security
- [API Headers](../api/headers.md) - HTTP headers and middleware
- [Environment Configuration](../environment/overview.md) - Security-related env vars
- [Error Handling](../errors/overview.md) - Secure error responses

## Resources

- [OWASP Cheat Sheet Series](https://cheatsheetseries.owasp.org/)
- [MDN Content Security Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/CSP)
- [MDN CORS](https://developer.mozilla.org/en-US/docs/Web/HTTP/CORS)
