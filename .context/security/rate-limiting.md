# Rate Limiting

Rate-limit enforcement for every `/api/**` request in Sunrise. Section caps are applied centrally in `proxy.ts` via a policy table; per-flow tighter caps live in handlers as additive checks on expensive sub-flows.

## Quick Reference

**Adding a new section cap** — edit one file: [`lib/security/rate-limit-policy.ts`](../../lib/security/rate-limit-policy.ts).

**Adding a per-flow sub-cap inside a handler** — import the relevant limiter (e.g. `chatLimiter`, `audioLimiter`) from `@/lib/security/rate-limit` and call it after auth.

| Need                                | Where                                                                                                    |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Change which paths get which tier   | `lib/security/rate-limit-policy.ts` (the policy table)                                                   |
| Change a tier's cap                 | `lib/security/constants.ts` (`LIMITS.*`) or an env var                                                   |
| Add a new built-in tier             | `RateLimitTier` union + `RATE_LIMIT_TIERS` registry in `lib/security/rate-limit.ts`                      |
| Add an **app/fork** tier or rule    | `registerRateLimitTier()` / `registerRateLimitRule()` — see [App / Fork Extension](#app--fork-extension) |
| Add a per-flow sub-cap to a handler | Import the limiter from `@/lib/security/rate-limit`, call it inline                                      |
| Disable rate-limiting in tests      | `RATE_LIMIT_BYPASS=true` (set in `tests/setup.ts` for all unit tests)                                    |

## Architecture

Two layers, each owning a distinct responsibility:

```
┌─ Request hits proxy.ts ──────────────────────────────────┐
│                                                          │
│  1. Origin validation (CSRF defense)                     │
│     Host routing: an org host's org, or 404/503/redirect │
│  2. applyRateLimit(request, namedOrgId) ← SECTION CAP    │
│       └─ getEffectiveRateLimitPolicy() → base + app rules│
│       └─ findRateLimitRule(pathname, policy) → rule      │
│       └─ resolveIdentifier(key, request) → token         │
│       └─ resolveRateLimitTier(tier).check(token)         │
│  3. Auth / redirects / security headers                  │
│                                                          │
└──────────────────────────────────────────────────────────┘
              │
              ▼
┌─ Route handler ──────────────────────────────────────────┐
│                                                          │
│  - Per-flow SUB-CAP applied here (optional, additive):   │
│    chatLimiter, audioLimiter, imageLimiter,              │
│    contactLimiter, inboundLimiter, embedChatLimiter,     │
│    passwordResetLimiter, agentChatLimiter,               │
│    apiKeyChatLimiter, uploadLimiter, inviteLimiter, etc. │
│                                                          │
└──────────────────────────────────────────────────────────┘
```

**Section caps** are the broad "this entire surface gets N/min" protection. They live in the [policy table](../../lib/security/rate-limit-policy.ts), are applied by [`applyRateLimit`](../../lib/security/rate-limit-middleware.ts), and route handlers do NOT call them directly.

**Per-flow sub-caps** are tighter limits on specific expensive operations (chat streaming, audio transcription, image attachments, contact form submissions). They stay in route handlers as additive checks against dedicated limiters.

A request to `/api/v1/admin/orchestration/chat/stream` gets BOTH: the orchestration section tier (120/min per admin user) AND the chat sub-cap (20/min per admin user) inside the handler. The two caps share no buckets — they're applied to different limiter instances with different keying.

## The Policy Table

Single source of truth. First match wins; rules are evaluated top to bottom.

| #   | Path matcher                                                         | Tier             | Key strategy   | Notes                                                         |
| --- | -------------------------------------------------------------------- | ---------------- | -------------- | ------------------------------------------------------------- |
| 1   | `/api/v1/admin/orchestration/`                                       | `orchestration`  | `session-user` | 120/min — chatty editor UI                                    |
| 2   | `/api/v1/admin/orgs/[id]` and its page's sections, `GET`/`HEAD` only | `admin-org-read` | `session-user` | 120/min — the staff org page's reads (t-1227); writes skip it |
| 3   | `/api/v1/admin/`                                                     | `admin`          | `session-user` | 30/min — core admin (users, logs, invitations, flags)         |
| 4   | `/api/v1/auth/`                                                      | `auth`           | `ip`           | 5/min — app-layer auth endpoints                              |
| 5   | `/api/auth/`                                                         | `auth`           | `ip`           | 5/min — better-auth's own routes                              |
| 6   | `/api/v1/mcp/`                                                       | `mcp`            | `api-key`      | 300/min — LLM-agent transport keyed per api-key               |
| 7   | `/api/v1/webhooks/`                                                  | `api`            | `api-key`      | 100/min keyed on the verified API key                         |
| 8   | `/api/v1/embed/`                                                     | `api`            | `embed-token`  | 100/min keyed on the verified embed token + IP                |
| 9   | `/api/v1/inbound/`                                                   | `api`            | `ip`           | 100/min — server-to-server (Slack, Postmark, etc.)            |
| 10  | `/api/v1/billing/webhook/`                                           | `api`            | `ip`           | 100/min — the payment provider's webhook (§139)               |
| 11  | `/api/v1/contact`                                                    | `api`            | `ip`           | 100/min — unauthenticated public submission                   |
| 12  | `/api/v1/waitlist`                                                   | `api`            | `ip`           | 100/min — the public waitlist routes (§125)                   |
| 13  | `/api/v1/client-errors`                                              | `api`            | `ip`           | 100/min — browser crash reports, unauthenticated              |
| 14  | `/api/v1/` (catch-all)                                               | `api`            | `session-user` | 100/min — everything else                                     |

**Order matters.** The orchestration rule (1) and the org-page rule (2) must come before the broader admin rule (3) — otherwise `/api/v1/admin/orchestration/agents` would match `/api/v1/admin/` first and land on the tighter 30/min admin tier. The MCP rule (6) and the consumer-specific rules (7–13) must come before the catch-all (14) — otherwise MCP would key on session-user (and fall back to IP, defeating the api-key keying), webhooks would key on session-user, and so on.

Tests in `tests/unit/lib/security/rate-limit-policy.test.ts` lock the order in place.

**The staff org page's reads (rule 2, t-1227).** `/admin/orgs/[id]` reads the org and seven of its sections (providers, privacy, entitlements, meters, plan, pricing terms, balance) from `/api/v1/admin/orgs/[id]/**`, and every form on the page reloads it after a save. Under the admin tier's 30/min, two loads and a save spent the cap and the third load replaced the page with a 429. Rule 2 counts only `GET` and `HEAD` of exactly those paths against a 120/min tier of their own; its `skip` sends every write to them on to the admin rule, so no write's cap moved. The page's two reads of the org's own subdomains (`/api/v1/admin/subdomains?orgId=…`) count there too: the rule's path matches the staff subdomain list and its `skip` admits it only with an `orgId`, so the whole list and the sidebar's held-for-review count keep the admin tier. The org export, the balance's write routes, the orgs list and every other admin route keep the admin tier, and a section added under an org later keeps it until it is listed in `ADMIN_ORG_READ_PATTERN`. The page's other admin reads (the price list and the version's tiers) are routes other pages read too, so they stay on the admin tier, as do the two requests the admin layout makes from the browser on every admin page (the config health banner and the sidebar's held-for-review count): four a load at `multi` under a prepaid way. A load, three saves and a reload spend 23 of the 30; a staff member who reloads the page more than about seven times in a minute can still lose the pricing sections (each says it could not be loaded; the rest of the page stays). `tests/unit/app/admin/orgs/[id]/page-request-cap.test.tsx` counts one load's requests through the real limiter and walks a load, three saves and a reload inside one minute.

## Section Tiers

Six section tiers, each backed by a single limiter instance in [`RATE_LIMIT_TIERS`](../../lib/security/rate-limit.ts):

| Tier             | Cap     | Env override                | Limiter                     |
| ---------------- | ------- | --------------------------- | --------------------------- |
| `admin`          | 30/min  | `RATE_LIMIT_ADMIN`          | `adminLimiter`              |
| `admin-org-read` | 120/min | `RATE_LIMIT_ADMIN_ORG_READ` | `adminOrgReadLimiter`       |
| `orchestration`  | 120/min | `RATE_LIMIT_ORCH_ADMIN`     | `orchestrationAdminLimiter` |
| `api`            | 100/min | `RATE_LIMIT_API`            | `apiLimiter`                |
| `mcp`            | 300/min | `RATE_LIMIT_MCP`            | `mcpLimiter`                |
| `auth`           | 5/min   | `RATE_LIMIT_AUTH`           | `authLimiter`               |

Caps are per-window (1 minute) using the sliding-window algorithm from `lib/security/rate-limit.ts`. Bumps via env vars are intended for development; production should run on the defaults. The `auth` cap is the OWASP brute-force floor — `RATE_LIMIT_AUTH` exists for parity (and the occasional shared-NAT dev loosen), but raise it in production only with a clear reason.

**Why `mcp` is separate from `api`.** MCP is a distinct interface — server-to-server, always API-key-authenticated, much chattier per session than human-driven REST traffic (LLM agents iterate through tool calls inside a conversation). The 100/min `api` cap is too tight for legitimate agent workloads; the 300/min default leaves room for normal activity while still rate-limiting a runaway agent loop within ~5 seconds. Per-customer budgets are tunable separately via `McpRateLimiter` against the `apiKey.rateLimit` field; the section tier here is the coarse ceiling above that.

## Key Strategies

How the dispatcher identifies the caller when building the bucket token. Token format: `mw:${tier}:${key}:${identifier}`.

| Strategy       | Identifier source                                                                                     | Fallback                 |
| -------------- | ----------------------------------------------------------------------------------------------------- | ------------------------ |
| `ip`           | `getClientIP(request)` — a verified self-call IP, then `X-Forwarded-For` (leftmost), then `X-Real-IP` | `127.0.0.1`              |
| `session-user` | better-auth `session.user.id`                                                                         | IP (`ip:${getClientIP}`) |
| `api-key`      | Stored id of the API key in `Authorization: Bearer <key>` (`key:sk:<id>` / `key:mcp:<id>`)            | IP (`ip:${getClientIP}`) |
| `embed-token`  | Stored id of the `X-Embed-Token` token + IP composite                                                 | IP (`ip:${getClientIP}`) |

**Why fallbacks exist.** Rate-limiting is best-effort defense in depth — if we can't identify the caller more precisely (auth provider down, session not yet established, missing header), we still want _some_ bucket rather than letting the request through unlimited. The fallback to IP gives unauthenticated/can't-resolve traffic a per-IP cap without changing the rule's intent for authenticated callers.

**A server page's call to its own API keys on the visitor, not the server.** `serverFetch` runs on the server, so the forwarding headers on its request name the server (`127.0.0.1` in development, the server's egress IP in production), and every signed-out visitor would share that one bucket (#967). So `serverFetch` sends the IP of the request it is rendering in `x-sunrise-client-ip`, HMAC-signed with a key derived from `BETTER_AUTH_SECRET` and valid for up to 60 seconds, and `getClientIP` takes it first when, and only when, the signature verifies. A forged, altered, expired or malformed value is ignored and the forwarding headers apply as before, so the header gives a client no way to pick its bucket. The expiry is rounded to a 30-second step so that identical self-calls in one render send identical headers and Next still dedupes them. A captured value is not tied to the request that carried it: replayed before it expires, it is charged to that visitor's bucket, so it can spend the visitor's allowance but cannot choose another IP. Because it lives in `getClientIP`, it reaches every IP-keyed bucket: the section limits here, per-flow sub-caps in handlers, and app key resolvers.

**The key space is open to forks.** These four are the built-in strategies; an app/fork registers its own (a workspace, a device id) via `registerRateLimitKeyResolver()` — see [App / Fork Extension](#app--fork-extension). A custom resolver returns the identifier segment (`org:123`) or `null` for the same IP fallback as the built-ins; a resolver that throws is logged as an error and falls back to IP (a fork bug must be loud, but must not fail open or take the API down). Identifiers must come from something the caller cannot freely choose. Compositing with `getClientIP()` is **not** a substitute for that: a caller who can vary the label mints a fresh bucket per request whatever else is in the token, so the cap never engages — see the example's comment.

**Credential strategies key on what the credential resolves to, never on the header.** `api-key` and `embed-token` look the presented value up (`lib/security/rate-limit-credentials.ts`) and key on the stored row's id; a value that names no live credential (unknown, revoked, expired, inactive, an embed token or MCP key whose org cannot be entered, or a format Sunrise does not issue) gets the IP bucket. The `Authorization` header is parsed exactly as the routes parse it (a case-sensitive `Bearer ` prefix).

- **Cost for a real caller.** A verified id is cached per process for 60s (never past the credential's `expiresAt`). In the second half of that window the cached id is still served and a re-check runs in the background, so a credential in steady use costs about one indexed lookup per 30s and none on the request path. A revoked credential loses its bucket at its next re-check.
- **Cost for made-up values.** A value with no cached verification is looked up only while the client IP has room in a separate **lookup budget** (30/min per IP). The slot is reserved before the query runs, so a burst of concurrent requests cannot race past it; over budget, the request is keyed on the IP with no lookup. Concurrent checks of the same value share one query.
- **The trade-off, chosen on purpose.** A real credential that is cold (unused for a minute, evicted, or a fresh process) while its IP has spent the lookup budget shares that IP's bucket until the budget frees up. Others filling the IP's _request_ bucket do not affect it — only lookups do. On a deploy whose proxy does not set `X-Forwarded-For` / `X-Real-IP`, every client is `127.0.0.1`, so this budget is shared install-wide; set the forwarding header (as `lib/security/ip.ts` already requires).
- **Failures.** A failed lookup logs a warning and falls back to IP; a failed background re-check keeps serving the cached id, re-armed for at most 2× the TTL since the last good check.

The check is only "does this credential exist and is it live" — scopes and origin checks stay with the route's own resolver, which still refuses a bad credential.

**Session resolution failure is a behaviour, not a panic.** When `auth.api.getSession` throws (DB outage, etc.), the dispatcher catches the error and falls back to IP keying — it does NOT propagate the auth error as the request's response. Route handlers that require authentication surface their own 401 downstream.

## Per-Org Request Cap

Every key strategy above identifies a **caller**. At `TENANCY_MODE=multi` that lets an org with many users or keys use as much capacity as all of them together. An org's `Org.settings.quotas.requestsPerMinute` (§110 t-789) is one number that caps the whole tenant, enforced by `applyRateLimit` as a **second counter on top of the matched rule** (`lib/security/org-request-cap.ts`):

1. The matched rule's per-caller check runs first, exactly as before. If it refuses, the request gets the 429 and the org's count does not go up, so one caller can use at most its own limit of the org's cap.
2. Then, if the caller acts for an org, the request is counted in that org's window, keyed by org id in `lib/security/org-request-cap.ts` (not a section-limiter token). Over the cap, it gets the same 429 envelope, with `X-RateLimit-Limit` set to the org's cap.

Per-caller fairness inside the org still applies, because both counters must pass.

**Where the org comes from: a verified principal, never a header.** `applyRateLimit` runs before the proxy strips and rewrites `x-sunrise-org`, so that header at this point is whatever the client sent, and it is ignored. The org is:

| Strategy                       | Org counted                                                                                                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session-user`                 | the org the guard will enter: the org the proxy resolved (an org subdomain's own, §140, else the fork's tenant resolver's answer), else the session's `activeOrgId` |
| `api-key` (`sk_`)              | the key row's `orgId`; an `admin`-scoped key, and an unbound key at `multi`, have none                                                                              |
| `api-key` (MCP)                | the key row's `orgId`, from the same lookup that checks the org can be entered                                                                                      |
| `embed-token`                  | none: the token is public (it is in the embedding page), so counting it would let anyone hold the tenant at its cap and lock out its members                        |
| `ip`, any fallback, custom key | none, so the request is not counted                                                                                                                                 |

The credential lookups already read these rows, so working out the org costs no extra query.

**A user is counted only against an org they can enter.** Neither a session's org nor a key's column is a membership: a removed member's session still names the org, and a resolver names an org by hostname whoever is calling. So for a session, or a user API key's owner, the membership is checked the way the guards check it (present, org `ACTIVE`) before the request is counted. The answer is cached for 30 seconds per user and org, and the check is made only for an org that has a cap. Someone who cannot enter the org is refused by the guard anyway, and counting them would let a former member, or anyone visiting the org's hostname, hold it at its cap.

**A user API key on a session-keyed route still counts.** Every `withAuth` route accepts `Authorization: Bearer sk_…`, and the catch-all rule keys on the session. So when the request carries an `sk_` key, the key is looked up (through the same cache and per-IP lookup budget as the `api-key` strategy) for its org, and that org is counted, ahead of the session's, as `withAuth` reads the key first. The request's own bucket is unchanged: the user's with a session, the IP's without. An MCP key is ignored there, since those routes refuse it.

**When nothing is counted:** at `single`; when the org has no `requestsPerMinute`; when no org could be worked out; when the user cannot enter the org; and on the ways out of a full org:

- **`/api/v1/admin/**`**, the platform operator's control plane. A tenant's traffic must not lock the operator out of `PATCH /api/v1/admin/orgs/[id]`, which is where a full cap is raised, and the operator's support work inside a customer's org should not be charged to that customer.
- **`/api/v1/orgs` and `/api/v1/orgs/switch`**, so a member of two orgs whose session names the full one can still list their orgs and move to the other. An org's own sub-routes (`/api/v1/orgs/[id]/…`) are counted.

The admin exemption is by path. That holds while only platform admins reach that surface, which is the default authorization policy; a fork that admits org admins there lets that traffic past its tenants' caps.

A refused request's `Retry-After` is the moment the sliding estimate next has room, not the end of the minute.

MCP and webhook traffic **is** counted: it is the tenant's own credentials calling.

**Setting it.** `PATCH /api/v1/admin/orgs/[id]` `{ settings: { quotas: { requestsPerMinute } } }` (a whole number, 1–100,000), or `writeOrgQuotas()` from a fork's billing code. At `multi` only the install org may write `quotas` (see [Costs → Per-org monthly budget cap](../admin/orchestration-costs.md#per-org-monthly-budget-cap) for the rule and the audit entry). `quotas` is replaced whole, so a write that sets one cap and leaves out the other removes the one left out.

**Caching and staleness.** Each org's cap, including "no cap", is cached for 30 seconds, so a request makes no database read while its org's entry is warm. The PATCH route clears the entry in its own process (`forgetOrgRequestCap(orgId)`; call it after `writeOrgQuotas()` too). The cache is held on `globalThis` so that clear reaches the proxy's copy. **Other instances can enforce the old cap for up to 30 seconds.** If the cap cannot be read, the org counter is skipped with a warning, and the per-caller limits still apply.

**It is per process**, like every section tier. With N instances an org can get up to N × its cap; see [Distributed Deployments](#distributed-deployments). Each org's window is a sliding estimate from this minute's count and the last minute's, weighted by how much of the last minute is still inside the window. A check is the same small amount of work whatever the cap. Each process keeps at most 10,000 cached caps, memberships and windows. An evicted window starts again at zero, so beyond that many capped orgs active in one process, the least recently used can briefly get a fresh cap's worth of requests.

## Per-Flow Sub-Caps (handler-applied)

These are NOT tiers. They're tighter caps on specific expensive operations, applied additively inside route handlers. The middleware's section tier still applies on top.

| Limiter                     | Cap                      | Used in                                                             |
| --------------------------- | ------------------------ | ------------------------------------------------------------------- |
| `chatLimiter`               | 20/min per user          | Admin chat streaming                                                |
| `consumerChatLimiter`       | 10/min per user          | Consumer chat streaming                                             |
| `embedChatLimiter`          | 10/min per token+IP      | Embed widget chat                                                   |
| `audioLimiter`              | 10/min per user          | Voice transcription (Whisper calls)                                 |
| `imageLimiter`              | 20/min per user          | Chat turns carrying image / PDF attachments                         |
| `contactLimiter`            | 5/hour per IP            | Contact form submissions                                            |
| `waitlistLimiter`           | 5/hour per IP            | Waitlist joins (§125)                                               |
| `waitlistInviteWaveLimiter` | 5/hour per admin         | Waitlist invite waves, up to 50 invitations each (§125)             |
| `inboundLimiter`            | 60/min per channel+IP    | Slack / Postmark / generic HMAC inbound                             |
| `passwordResetLimiter`      | 3/15min per IP           | Password reset requests                                             |
| `verificationEmailLimiter`  | 3/15min per IP           | Email verification resends                                          |
| `acceptInviteLimiter`       | 5/15min per IP           | Invitation acceptance                                               |
| `inviteLimiter`             | 10/15min per IP          | Sending invitations                                                 |
| `uploadLimiter`             | 10/15min per IP          | File uploads                                                        |
| `cspReportLimiter`          | 20/min per IP            | CSP violation reports                                               |
| `exportLimiter`             | 10/min per calling user  | Bulk-export endpoints (conversations export, subject-access export) |
| `cleanupRefineLimiter`      | 12/min per user          | Document Clean Up section-refine (inline editor's direct LLM call)  |
| `providerKeyTestLimiter`    | 10/min per org, per flow | Saving, and separately testing, an org's own AI key (§137)          |
| `agentChatLimiter`          | per-agent RPM (dynamic)  | Consumer chat with `rateLimitRpm` override                          |
| `apiKeyChatLimiter`         | per-key RPM (dynamic)    | Webhook triggers with `rateLimitRpm` override                       |

Per-flow caps are token-prefixed (`audio:user:${userId}`, `embed:user:${token}:${ip}`, etc.) so they don't collide with the middleware's section tier buckets.

Each per-flow cap is env-tunable through the same `envInt()` mechanism as the tiers, via `RATE_LIMIT_<NAME>` (e.g. `RATE_LIMIT_UPLOAD`, `RATE_LIMIT_CHAT`, `RATE_LIMIT_EXPORT`). A positive integer overrides the default; anything else (unset, non-numeric, ≤ 0) falls back. The time-window constants (`*_INTERVAL`) are intentionally NOT env-tunable — they encode OWASP-aligned abuse windows that shouldn't drift per deployment. See [Configuration](#configuration) for the full list.

## Anti-Patterns

### Don't call section limiters from route handlers

**Wrong:**

```typescript
import { adminLimiter } from '@/lib/security/rate-limit';
import { getClientIP } from '@/lib/security/ip';

export const GET = withAdminAuth(async (request) => {
  const ip = getClientIP(request);
  const rl = adminLimiter.check(ip);
  if (!rl.success) return createRateLimitResponse(rl);
  // ... handler body
});
```

This pattern double-applies the section cap — the middleware already enforced it on this exact path. The redundant call burns a token from the same bucket the middleware just consumed from, halving the user's actual budget.

**Right:**

```typescript
export const GET = withAdminAuth(async (request) => {
  // No section limiter call — middleware applied it via the policy table.
  // ... handler body
});
```

### Don't add policy rules at the bottom

**Wrong:** appending a new rule after the `/api/v1/` catch-all. The catch-all matches everything, so the new rule never fires.

**Right:** insert the new rule above any broader rule it overlaps with. The policy is ordered most-specific-first; a new rule for `/api/v1/foo/bar` goes above the `/api/v1/foo/` rule (if one exists) and above the catch-all.

### Don't hand-roll 429 responses

**Wrong:**

```typescript
return new Response('Too Many Requests', { status: 429 });
```

Clients can't back off without `Retry-After` and `X-RateLimit-*` headers.

**Right:** the dispatcher already uses `createRateLimitResponse(result)` — which builds the standard error envelope plus all the rate-limit headers — for every 429. Per-flow sub-caps inside handlers use the same helper:

```typescript
import { contactLimiter, createRateLimitResponse } from '@/lib/security/rate-limit';
import { getClientIP } from '@/lib/security/ip';

const result = contactLimiter.check(`ip:${getClientIP(request)}`);
if (!result.success) return createRateLimitResponse(result);
```

### Don't mock `@/lib/security/rate-limit` to make tests pass

**Wrong:** in a unit test for a route handler, `vi.mock('@/lib/security/rate-limit')` so the limiter "always succeeds". This proves the test calls a mocked function — it proves nothing about real rate-limit behaviour.

**Right:** `tests/setup.ts` sets `RATE_LIMIT_BYPASS=true` for the entire unit suite, which makes `applyRateLimit` a no-op at the proxy layer. Route-handler tests don't need to think about section rate limits.

Tests that specifically exercise rate-limit behaviour (the dispatcher, a per-flow sub-cap) clear the bypass in their own scope:

```typescript
beforeEach(() => {
  vi.stubEnv('RATE_LIMIT_BYPASS', '');
  // Reset any limiter buckets the test will use:
  RATE_LIMIT_TIERS.orchestration.reset('mw:orchestration:session-user:user:user_test123');
});
```

See [`tests/unit/lib/security/rate-limit-middleware.test.ts`](../../tests/unit/lib/security/rate-limit-middleware.test.ts) for the canonical pattern.

## Configuration

| Variable                                                                                                                                                                                                                                                                                                                                                                                          | Purpose                                                                             | Default                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `RATE_LIMIT_ADMIN`                                                                                                                                                                                                                                                                                                                                                                                | Override the `admin` tier cap (per-minute)                                          | `30`                                                        |
| `RATE_LIMIT_ADMIN_ORG_READ`                                                                                                                                                                                                                                                                                                                                                                       | Override the `admin-org-read` tier cap (per-minute): the staff org page's reads     | `120`                                                       |
| `RATE_LIMIT_ORCH_ADMIN`                                                                                                                                                                                                                                                                                                                                                                           | Override the `orchestration` tier cap (per-minute)                                  | `120`                                                       |
| `RATE_LIMIT_API`                                                                                                                                                                                                                                                                                                                                                                                  | Override the `api` tier cap (per-minute)                                            | `100`                                                       |
| `RATE_LIMIT_MCP`                                                                                                                                                                                                                                                                                                                                                                                  | Override the `mcp` tier cap (per-minute)                                            | `300`                                                       |
| `RATE_LIMIT_AUTH`                                                                                                                                                                                                                                                                                                                                                                                 | Override the `auth` tier cap (per-minute) — OWASP floor, raise with care            | `5`                                                         |
| `RATE_LIMIT_PASSWORD_RESET` · `RATE_LIMIT_CONTACT` · `RATE_LIMIT_WAITLIST` · `RATE_LIMIT_WAITLIST_INVITE_WAVE` · `RATE_LIMIT_ACCEPT_INVITE` · `RATE_LIMIT_UPLOAD` · `RATE_LIMIT_INVITE` · `RATE_LIMIT_CSP_REPORT` · `RATE_LIMIT_CHAT` · `RATE_LIMIT_CONSUMER_CHAT` · `RATE_LIMIT_AUDIO` · `RATE_LIMIT_EXPORT` · `RATE_LIMIT_IMAGE` · `RATE_LIMIT_CLEANUP_REFINE` · `RATE_LIMIT_PROVIDER_KEY_TEST` | Override the matching per-flow sub-cap (count only; `*_INTERVAL` windows are fixed) | see [Per-Flow Sub-Caps](#per-flow-sub-caps-handler-applied) |
| `RATE_LIMIT_STORE`                                                                                                                                                                                                                                                                                                                                                                                | Backing store for the **async** limiter variants only                               | `memory`                                                    |
| `REDIS_URL`                                                                                                                                                                                                                                                                                                                                                                                       | Redis connection string (required if `RATE_LIMIT_STORE=redis`)                      | —                                                           |
| `RATE_LIMIT_BYPASS`                                                                                                                                                                                                                                                                                                                                                                               | Test/dev escape hatch — `true` short-circuits the dispatcher                        | unset                                                       |

`RATE_LIMIT_BYPASS` is intended for the test suite and local development convenience. It MUST NOT be set in production.

## Distributed Deployments

The default section limiters and per-flow sub-caps are **in-process LRU caches** — each Node.js instance maintains its own buckets. That's sufficient for single-server deployments and for the starter template's out-of-the-box behaviour.

For multi-server or multi-region deployments, swap the sync `createRateLimiter` instances for the async store-backed variants:

| Sync (default)            | Async (Redis-backed)           |
| ------------------------- | ------------------------------ |
| `createRateLimiter`       | `createAsyncRateLimiter`       |
| `createDynamicLimiter`    | `createAsyncDynamicLimiter`    |
| `RateLimiter` (interface) | `AsyncRateLimiter` (interface) |

The async variants read from `getStore()`, which honours `RATE_LIMIT_STORE=redis` + `REDIS_URL`. See [`lib/security/rate-limit-stores/`](../../lib/security/rate-limit-stores/) for the store interface (`MemoryRateLimitStore`, `RedisRateLimitStore`).

**Subtle correctness note.** The async variants compare with `<=` (count-after-add) while the sync variants compare with `<` (count-before-add). Both allow exactly `maxRequests` per window; the operators differ to compensate for `store.increment()` returning count-after-add. Tests in `tests/unit/lib/security/rate-limit.test.ts` lock this in.

## Adding a New Tier

Three edits, in order:

1. **Declare the limiter** in [`lib/security/rate-limit.ts`](../../lib/security/rate-limit.ts):

   ```typescript
   export const billingAdminLimiter = createRateLimiter({
     interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
     maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.BILLING_ADMIN,
     uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
   });
   ```

2. **Extend the registry**:

   ```typescript
   export type RateLimitTier = 'admin' | 'orchestration' | 'api' | 'mcp' | 'auth' | 'billing';

   export const RATE_LIMIT_TIERS: Record<RateLimitTier, RateLimiter> = {
     admin: adminLimiter,
     orchestration: orchestrationAdminLimiter,
     api: apiLimiter,
     mcp: mcpLimiter,
     auth: authLimiter,
     billing: billingAdminLimiter,
   };
   ```

3. **Add the rule** to [`lib/security/rate-limit-policy.ts`](../../lib/security/rate-limit-policy.ts), placed in order:

   ```typescript
   { match: /^\/api\/v1\/admin\/billing\//, tier: 'billing', key: 'session-user' },
   ```

   Update the length and order assertions in `tests/unit/lib/security/rate-limit-policy.test.ts`.

## App / Fork Extension

The three edits above ("Adding a New Tier") are how **Sunrise itself** adds a built-in tier — they edit core files. Apps and forks should NOT edit `RATE_LIMIT_POLICY`, the `RateLimitTier` union, or the `RATE_LIMIT_TIERS` registry. Instead, fill in **`lib/app/rate-limit.ts`** — its `registerAppRateLimits()` is **auto-wired**: the rate-limit middleware imports and calls it once at module load (in the middleware runtime, the realm `proxy.ts` evaluates the policy in), so you never hunt for a startup hook:

```typescript
// lib/app/rate-limit.ts
import { createRateLimiter, registerRateLimitTier } from '@/lib/security/rate-limit';
import {
  registerRateLimitKeyResolver,
  registerRateLimitRule,
} from '@/lib/security/rate-limit-policy';
import { getClientIP } from '@/lib/security/ip';
import { SECURITY_CONSTANTS } from '@/lib/security/constants';
import { auth } from '@/lib/auth/config';
import { currentWorkspaceFor } from '@/lib/app/workspaces'; // your own code

export function registerAppRateLimits(): void {
  // 1. (optional) register an app-specific section tier
  registerRateLimitTier(
    'billing',
    createRateLimiter({
      interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
      maxRequests: 40,
      uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
    })
  );

  // 2. (optional) register a custom key strategy — BEFORE any rule that uses it.
  //    Return the identifier segment, or null to fall back to a per-IP bucket.
  //
  //    The identifier MUST derive from something the caller cannot freely
  //    choose: an authenticated principal, or a value you verify here. Never
  //    echo a raw client header (`x-org-id`, raw `x-forwarded-for`) — a caller
  //    who controls the label mints a fresh bucket per request and walks
  //    straight past the cap.
  //
  //    Compositing with getClientIP() does NOT rescue an unverified label.
  //    It bounds who SHARES a bucket, not how many buckets one caller can
  //    mint: vary `x-org-id` from a single IP and every request lands in its
  //    own counter. Minting also evicts real callers' counters from the
  //    limiter's LRU (MAX_UNIQUE_TOKENS, 500 per tier), resetting their
  //    windows. Return null when you cannot verify — the per-IP fallback is
  //    a real cap; a mintable bucket is no cap at all.
  //
  //    This mirrors the built-in 'session-user' strategy, which resolves the
  //    session rather than trusting a header. Resolvers run on the hot path,
  //    so prefer a signed cookie or token you can verify without I/O where
  //    you have one.
  //
  //    A cap for a whole org is not this: it is built in. Set the org's
  //    `quotas.requestsPerMinute` (see "Per-Org Request Cap"). A fork that
  //    already registered an 'org' resolver from an earlier version of this
  //    recipe still boots; 'org' is not a built-in key name.
  registerRateLimitKeyResolver('workspace', async (request) => {
    const session = await auth.api.getSession({ headers: request.headers });
    const workspaceId = session?.user?.id ? await currentWorkspaceFor(session.user.id) : null;
    return workspaceId ? `workspace:${workspaceId}` : null;
  });

  // 3. point an app path at a tier (built-in or app) and a key (built-in or app)
  registerRateLimitRule({ match: /^\/api\/v1\/billing\//, tier: 'billing', key: 'workspace' });
}
```

`lib/app/rate-limit.ts` is one of the `lib/app/` auto-wired bootstrap files (alongside `lib/app/env.ts`, `lib/app/capabilities.ts`, `lib/app/admin-nav.ts`) — each imported by the core consumer in its runtime so a fork registers without wiring. **Why a per-file split rather than one shared bootstrap call:** Next.js bundles middleware, server route-handlers, and the client as three separate module realms, so a module-level registration only takes effect in the realm where it runs; rate-limit state lives in the middleware realm, so it's wired from the middleware. See [Building on Sunrise → §4](../../CUSTOMIZATION.md#4-configuration--environment--the-libapp-surface).

**How app rules are merged.** `getEffectiveRateLimitPolicy()` (called by the dispatcher on every request) returns the base policy with app rules spliced in **after every built-in Sunrise rule and before the `/api/v1/` catch-all**. So an app rule governs the app's own namespace without restating — or being able to shadow — any Sunrise rule. `resolveRateLimitTier(name)` resolves built-in and app tiers from one registry.

**Security constraints (enforced at registration — these throw):**

- **`registerRateLimitTier` cannot override a built-in tier.** Registering `'admin'`, `'auth'`, `'mcp'`, etc. (or a duplicate app name) throws. The collision check is case-insensitive — `'Admin'` is also rejected so a confusable can't ship alongside the real lowercase tier. A fork cannot silently swap the 30/min `admin` limiter for a looser one.
- **`registerRateLimitRule` cannot match a Sunrise-protected namespace.** A rule whose matcher could fire for an arbitrary path under `/api/v1/admin/**`, `/api/auth/**`, `/api/v1/auth/**`, or `/api/v1/mcp/**` is rejected — so an overly-broad matcher like `/^\/api\/v1\//` throws at registration. Matchers nested _deeper_ than a Sunrise namespace (e.g. a regex targeting `/api/v1/admin/orchestration/...` specifically) slip past the guard but are still protected by **first-match ordering**: app rules are spliced after every Sunrise rule, so Sunrise's narrower rule for that sub-path always wins before the fork's rule is evaluated. The registration guard catches the broad-shadow case loudly; ordering catches everything else.
- **`registerRateLimitKeyResolver` cannot override a built-in strategy.** Registering `'ip'`, `'session-user'`, `'api-key'` or `'embed-token'` (case-insensitively, or a duplicate app key under a different function) throws — re-keying `'session-user'` would change who shares a bucket on every Sunrise rule.
- **A rule naming a custom key with no registered resolver throws at registration.** Register the resolver first; otherwise the middleware could not identify callers for the rule. (Defence in depth: if a custom key somehow reaches the dispatcher unresolved, it logs an error and applies a per-IP bucket rather than failing open.)
- **Boot fails if any rule references an unresolved tier.** After `registerAppRateLimits()` runs, the middleware walks the effective policy and throws if any rule's `tier` doesn't resolve via `resolveRateLimitTier`. A typo like `tier: 'billling'` would otherwise type-check cleanly (the rule shape widens to `RateLimitTier | (string & {})` for fork ergonomics) and silently fail open at request time — no limiter found means no rate limit applied. The boot-time integrity check converts that runtime hole into a clear startup error naming the rule and the unresolved tier.

App tiers/rules are developer config applied at startup — not attacker-reachable input. The guard exists so a fork author can't _accidentally_ weaken an auth/admin cap, not as a defense against a malicious operator (who owns the process anyway).

## Decision History

### Rate Limiting: Centralised Policy Table + Middleware Dispatch

**Decision:** every rate-limit decision flows from a single declarative policy table at `lib/security/rate-limit-policy.ts`; the dispatcher (`applyRateLimit`) is called once from `proxy.ts` for every API request. Route handlers don't call section limiters.

**Rationale:**

- A starter template that asks every developer to remember `{ rateLimit: '…' }` on every new route will eventually ship a route without it. The policy table makes the right thing the default — every new `/api/v1/**` route inherits 100/min keyed on session-user with zero handler work.
- Single audit surface. Reviewing rate-limit policy = reading one file. Adding a new section, splitting a tier, tightening a cap — all happen in one place, not scattered across handlers.
- Per-flow sub-caps still live in handlers because they're tighter per-operation protection layered on top of the section cap, not the section cap itself.

**Rejected alternative:** a `{ rateLimit: 'tier' }` option on `withAdminAuth`. Wrapper-as-discipline is the foot-gun this design avoids — every new route author has to remember the annotation, and the policy is scattered across 100+ handler files instead of one table. Reverted in commit `b4008770` before landing.

**Trade-off:** one extra middleware hop per request to consult the policy table and resolve the key. Negligible — the lookup is a regex test against ≤ 10 rules; session resolution piggybacks on the existing better-auth call that auth-gated handlers would make anyway.

## Related Documentation

- [Security Overview](./overview.md) — security primitives and the broader request lifecycle
- [Security Gotchas](./gotchas.md) — anti-patterns and the right way to use each primitive
- [Environment Configuration](../environment/overview.md) — security-related env vars
- [Auth Security](../auth/security.md) — authentication-specific security
