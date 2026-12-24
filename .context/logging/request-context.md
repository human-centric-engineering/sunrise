# Request Context Tracing

**Related**: [Logging Overview](./overview.md) | [Best Practices](./best-practices.md) | [API Endpoints](../api/endpoints.md)

Request context utilities enable distributed tracing across your application. All API routes use request context tracing to correlate logs across requests.

## Quick Reference

| Need             | Use                                                          |
| ---------------- | ------------------------------------------------------------ |
| API route logger | `getRouteLogger(request)` from `@/lib/api/context`           |
| Pin the endpoint | `getRouteLogger(request, { endpoint: '/api/v1/x/[token]' })` |
| Get request ID   | `getRequestId()` from `@/lib/logging/context`                |
| Get user context | `getUserContext()` from `@/lib/logging/context`              |
| Full context     | `getFullContext(request)` from `@/lib/logging/context`       |

## Standard Pattern: getRouteLogger()

The recommended way to add context tracing to API routes:

```typescript
import { getRouteLogger } from '@/lib/api/context';

export async function POST(request: NextRequest) {
  const log = await getRouteLogger(request);

  log.info('Processing request');
  // All log entries automatically include:
  // - requestId (for distributed tracing)
  // - userId, sessionId (if authenticated)
  // - method, endpoint (with id/credential segments collapsed), userAgent
  // and never the URL — see "What the context never carries" below

  try {
    const result = await doWork();
    log.info('Request completed', { resultId: result.id });
    return successResponse(result);
  } catch (error) {
    log.error('Request failed', error);
    return errorResponse('FAILED', 'Operation failed');
  }
}
```

## Available Context Utilities

| Function                   | Description                                                 | Async | Location                 |
| -------------------------- | ----------------------------------------------------------- | ----- | ------------------------ |
| `getRouteLogger(request)`  | **Standard** - Get scoped logger for API routes             | Yes   | `lib/api/context.ts`     |
| `getRequestId()`           | Get or generate request ID from headers                     | Yes   | `lib/logging/context.ts` |
| `getUserContext()`         | Extract userId, sessionId, email from session               | Yes   | `lib/logging/context.ts` |
| `getFullContext(request)`  | Combined request + user context (+ `orgId`, §106)           | Yes   | `lib/logging/context.ts` |
| `getEndpointPath(request)` | Loggable path: no query, id/credential segments → `[param]` | No    | `lib/logging/context.ts` |
| `generateRequestId()`      | Generate new unique request ID (16-char nanoid)             | No    | `lib/logging/context.ts` |
| `getClientIp()`            | Get client IP from proxy headers                            | Yes   | `lib/logging/context.ts` |

## What the context never carries (#685)

The logger redacts **by key name only** (`SECRET_FIELDS` / `PII_FIELDS` in
`lib/logging/index.ts`) — it never looks inside a value. A field literally
named `token` is redacted; the same token inside a field named `url`,
`endpoint` or `path` is written verbatim to stdout and to the admin log
buffer, whose `search` greps the serialised context. And because the request
context is bound to **every** line a route logs, a route that carefully keeps
a secret out of its own log fields still leaks it through the context. So the
context is built to hold nothing a value-blind redactor would miss:

- **No `url`.** `getRequestContext()` / `getFullContext()` do not return the
  request URL at all — its query string can hold a token or a searched-for
  email, and its path the same credential `endpoint` would. `method` +
  `endpoint` identify the request.
- **`endpoint` is collapsed.** `getEndpointPath()` drops the query and
  replaces each id- or credential-shaped segment with `[param]`
  (`collapseDynamicSegments()` in `lib/logging/redact-path.ts`): UUIDs, cuids,
  hex of 20+ characters, email addresses (`@` / `%40`), JWTs, and 20+
  character base64 / base64url / percent-encoded tokens that contain a digit
  or mixed case. Short
  readable segments (`v1`, `admin`, `123`) and readable slugs of any length
  (`provider-models`, `how-we-scaled-to-10000-users`) stay.
- **Every other server-side logged path is collapsed the same way**: the proxy's
  `http_access` `path` (which covers page routes such as `/s/<token>` as well
  as API routes), the guards' `path` on their refusal and ownership lines
  (`loggablePath()`), the auth catch-all's `authPath` (better-auth serves
  `/reset-password/<token>`), and the rate-limit middleware's unknown-tier
  warning. A
  new log line that carries a request path should go through
  `collapseDynamicSegments()` / `loggablePath()` too.
- **Outbound URLs go through `loggableUrl()`** (#953): origin plus the
  collapsed path, with userinfo, query and fragment dropped, and
  `[unparseable-url]` or `[non-http-url]` for anything else. Webhook and signed URLs
  often carry their credential in one of those parts. Hook and
  webhook-subscription deliveries, the escalation webhook, the webhook create
  and test routes, the `send_notification` webhook step's log line and
  knowledge-base URL fetches use it. **Since t-778 the logger also does it
  itself**: its sanitiser passes every string it writes (the message, an
  error's message and stack, any field under any key) through
  `loggableUrlsInText()`, so an absolute http(s) URL a call site forgot to
  reduce is reduced anyway. Calling `loggableUrl()` at the call site is still
  right, because it names the field honestly. Relative paths are not touched
  by the logger: they are the request's own route, and go through
  `loggablePath()` at the call site as above. `describeFetchFailure()`
  reduces any URL quoted in a fetch error the same way. A step's persisted
  `output` keeps the working URL, because later steps and resumed runs read
  it; the executions list, execution detail, live view, run streams and
  Markdown report show it reduced, and the supervisor model is given it
  reduced (`withDisplayUrls()`, t-777). The approver status page reduces
  step configs only, because the chat approval cards use the outputs.

A segment containing `:` is judged part by part (t-778), so a Telegram bot
path (`/bot123456789:AAH…/sendMessage`) collapses. The heuristic cannot see a
secret under 20 characters (deliberately: below that a token cannot be told
from a route word or short id, and the webhook secrets this exists for are
longer), one with other
characters (dots outside a JWT), a
20+ character secret that reads as a slug or is one case with no digits, or a
secret split across short catch-all segments. A route with a dynamic segment
like that **declares its credential segments** (t-933): core's
`CREDENTIAL_PATHS` in `lib/logging/redact-path.ts` (better-auth's
`/api/auth/reset-password/[token]`) and a fork's `appCredentialPaths` in
`lib/app/credential-paths.ts`. A declared segment is collapsed whatever its
length, in every sink above as well as Sentry and page-view analytics, because
they all call `collapseDynamicSegments()`. Patterns are written like the
route's folders (`/m/[joinRef]`, `/files/[...path]`) without route groups
or slots, start with a literal segment, cover the paths below them, and are tried at every offset so a
`basePath` or locale prefix does not hide the route. A malformed one is skipped
(the logger depends on this module, so it cannot log the skip) and
`redact-path.test.ts` fails, naming it.

An API route can still **pin its pattern** for its own log lines, which is
then logged verbatim:

```typescript
const log = await getRouteLogger(request, { endpoint: '/api/v1/admin/invitations/[email]' });
```

To check a route, assert on the object passed to `logger.withContext`, not
on the log fields — see `tests/unit/lib/api/context.redaction.test.ts`.

**Note:** For rate limiting and security, use `getClientIP()` from `lib/security/ip.ts` instead — it validates IP format and provides a fallback value. The logging `getClientIp()` is for tracing purposes only.

## Request ID Propagation

### How It Works

1. `proxy.ts` keeps the `x-request-id` a request arrived with if it looks like an
   ID, or generates one
2. It passes the ID on to the app in the request's `x-request-id` header, and
   returns it in the response's
3. `getRouteLogger()` and the other context helpers read it, so every line one
   request logs has the same ID
4. `withAuth` / `withAdminAuth` also put it in scope
   (`lib/logging/request-scope.ts`), so a failure logged deep inside a route
   carries it. A route with no guard passes `{ request }` to `handleAPIError`,
   `errorResponse`, `sseResponse` or `recordFailure`, or wraps itself in
   `runInRequestScope()`

Sunrise's own browser code does not send the header. Each request from a page
has its own ID, and lines logged in the browser have none.

**What counts as an ID:** 1 to 128 letters, digits and `. _ : = + -`, which covers
UUIDs, nanoids and trace IDs, so one your gateway sets is kept. Anything else is
treated as missing, so this header cannot put sentences, markup or very long text
on your log lines. (`userAgent` is still logged as sent, wherever personal data is
not redacted.) The check is `acceptRequestId()` (`lib/logging/request-id.ts`). Use it, or
`getRequestId()`, wherever you read the header yourself: a path the proxy's
matcher skips, such as a page path ending `.png`, arrives with whatever the
caller sent.

A caller can still send an ID it made up or used before, so never show the ID to
a person or trust it to be unique: that is what the
[error reference](../errors/error-references.md) is for.

### Example Flow

```typescript
// 1. Client makes request
// Request ID generated: "abc123def456..."

// 2. Server logs with request ID
import { getRequestId } from '@/lib/logging/context';

export async function POST(request: NextRequest) {
  const requestId = await getRequestId();
  const requestLogger = logger.withContext({ requestId });

  requestLogger.info('Request received', {
    endpoint: '/api/v1/users',
    method: 'POST',
  });

  // All logs from this logger include requestId
  requestLogger.info('Validating input');
  requestLogger.info('Creating user');
  requestLogger.info('Request complete');
}
```

**Output**:

```json
{"timestamp":"...","level":"info","message":"Request received","context":{"requestId":"abc123..."},"meta":{"endpoint":"/api/v1/users","method":"POST"}}
{"timestamp":"...","level":"info","message":"Validating input","context":{"requestId":"abc123..."}}
{"timestamp":"...","level":"info","message":"Creating user","context":{"requestId":"abc123..."}}
{"timestamp":"...","level":"info","message":"Request complete","context":{"requestId":"abc123..."}}
```

## User Context

Add user context to logs:

```typescript
import { getUserContext } from '@/lib/logging/context';

export async function POST(request: NextRequest) {
  const userContext = await getUserContext();
  const userLogger = logger.withContext(userContext);

  // All logs include userId, sessionId, email (if authenticated)
  userLogger.info('User action', { action: 'create-post' });
}
```

## Combined Context

Full context (request + user):

```typescript
import { getFullContext } from '@/lib/logging/context';

export async function POST(request: NextRequest) {
  const context = await getFullContext(request);
  const contextLogger = logger.withContext(context);

  // Includes: requestId, userId, sessionId, email, method, userAgent
  // (no url — see "What the context never carries" above)
  contextLogger.info('Processing request');
}
```

## Using Request Context in Practice

Request context tracing enables powerful debugging and monitoring capabilities.

### Debugging with Request IDs

When a user reports an issue, ask for the **reference** on the error they saw,
such as `K7QM-3XTP`. Every server failure shows one, and the same reference is
on its log line, beside the request ID. See
[Error References](../errors/error-references.md).

1. Search the logs, or `/admin/logs`, for the reference. That finds the failure.
   At `TENANCY_MODE=multi`, `/admin/logs` leaves out lines logged outside the
   reader's org, which includes every page that failed to render: search your log
   service instead ([why](../errors/error-references.md#looking-one-up)).
2. Take the `requestId` from that line and search for it. That finds everything
   else the request logged.

The request ID itself is never shown on screen. A developer can read it from the
`x-request-id` response header in the browser's dev tools.

**Find all logs for a specific request:**

```bash
# Development: grep server output
grep "abc123def456" logs/app.log

# Production (DataDog):
requestId:"abc123def456"

# Production (CloudWatch Logs Insights):
fields @timestamp, @message
| filter context.requestId = "abc123def456"
| sort @timestamp asc
```

This shows the complete request lifecycle:

```
19:23:45 INFO  Creating user                    {requestId: "abc123...", endpoint: "/api/v1/users"}
19:23:45 DEBUG Validating input                 {requestId: "abc123..."}
19:23:46 INFO  Sending welcome email            {requestId: "abc123..."}
19:23:47 ERROR Email provider timeout           {requestId: "abc123...", provider: "resend"}
19:23:47 INFO  User created (email pending)     {requestId: "abc123...", userId: "user_789"}
```

### Tracing User Activity

Track all actions by a specific user across multiple requests:

```bash
# Find all requests from a user
# DataDog:
userId:"user_789"

# CloudWatch:
fields @timestamp, context.requestId, @message
| filter context.userId = "user_789"
| sort @timestamp desc
| limit 100
```

**Common investigation patterns:**

| Question                         | Query                                           |
| -------------------------------- | ----------------------------------------------- |
| What did user X do today?        | `userId:"user_789" @timestamp:[today TO now]`   |
| Which users hit this error?      | `level:error message:"Payment failed"`          |
| What requests came from this IP? | `context.ip:"192.168.1.100"`                    |
| Show slow requests (>2s)         | `duration_ms:>2000`                             |
| Find failed auth attempts        | `message:"Login failed" endpoint:"/api/auth/*"` |

### Admin Logs Viewer

The admin dashboard at `/admin/logs` shows recent application logs with full context:

- **Filter by level**: Show only errors, warnings, or info
- **Search**: Find logs containing specific text
- **Request correlation**: Click a requestId to see all related logs
- **User context**: See userId/sessionId for authenticated requests

**Note**: The admin logs viewer uses an in-memory buffer (last 1000 entries). For production with multiple instances, use a log aggregation service.

### Correlating Frontend and Backend

The `x-request-id` header enables end-to-end tracing:

```typescript
// Frontend: Include request ID in error reports
try {
  const response = await fetch('/api/v1/orders', { method: 'POST', body });
  const requestId = response.headers.get('x-request-id');

  if (!response.ok) {
    // Include requestId in error tracking (Sentry, etc.)
    captureError(new Error('Order failed'), { requestId });
  }
} catch (error) {
  // Network errors won't have requestId
  captureError(error);
}
```

To show a person something to quote, use the error's reference, not the request
ID. It is in the response body, and on the error `apiClient` throws:

```typescript
// Frontend: show the reference for support
try {
  await apiClient.post('/api/v1/orders', { body });
} catch (error) {
  // <SaveError> does this for a form. Undefined for an error the person can fix.
  const reference = error instanceof APIClientError ? error.reference : undefined;
}
```

### Production Alerting Examples

Set up alerts based on context-aware log queries:

```yaml
# Alert: High error rate for specific endpoint
- name: Payment API Errors
  query: level:error AND endpoint:"/api/v1/payments/*"
  threshold: '> 10 in 5 minutes'
  notify: payments-team

# Alert: Specific user experiencing issues
- name: VIP User Errors
  query: level:error AND userId:"vip_customer_123"
  threshold: '> 3 in 1 hour'
  notify: customer-success

# Alert: Unusual activity pattern
- name: Suspicious Auth Activity
  query: message:"Login failed" AND context.ip:*
  group_by: context.ip
  threshold: '> 20 per IP in 10 minutes'
  notify: security-team
```

## Log Aggregation Services

### Supported Services

- **DataDog** - Full-featured APM and logging
- **AWS CloudWatch** - AWS-native logging
- **Grafana Loki** - Open-source, Prometheus-compatible
- **Splunk** - Enterprise log management
- **Elasticsearch + Kibana** - Self-hosted, powerful search

### Why Use Log Aggregation

- Centralized search across all servers
- Real-time alerting on error patterns
- Performance monitoring and dashboards
- Correlation with metrics and traces
- Long-term log retention and analysis

### Querying Logs

Example queries (DataDog syntax):

```
# Find all errors from specific user
level:error AND userId:"user_123"

# Find slow database queries
duration_ms:>1000 AND query:*

# Find failed payment attempts
provider:stripe AND success:false

# Trace specific request
requestId:"abc123def456..."

# Find authentication failures
message:"Login failed" AND @timestamp:[now-1h TO now]
```

### Setting Up Alerts

Example alert rules:

```yaml
# Alert on high error rate
- name: High Error Rate
  condition: count(level:error) > 100 in 5 minutes
  severity: critical
  notify: oncall-team

# Alert on payment failures
- name: Payment Failures
  condition: count(provider:stripe AND success:false) > 10 in 1 hour
  severity: high
  notify: finance-team

# Alert on slow queries
- name: Slow Database Queries
  condition: avg(duration_ms) > 2000 in 10 minutes
  severity: warning
  notify: engineering-team
```

## Related Documentation

- [Logging Overview](./overview.md) - Fundamentals and log levels
- [Best Practices](./best-practices.md) - Patterns and performance
- [Error References](../errors/error-references.md) - The code a person quotes
- [API Endpoints](../api/endpoints.md) - API logging patterns

## See Also

- `lib/logging/context.ts` - Context utilities (getFullContext, getRequestId, etc.)
- `lib/api/context.ts` - Route logger helper (getRouteLogger)
- `lib/logging/request-scope.ts` - The request ID in scope behind the guards
- `proxy.ts` - Request ID generation and forwarding
