/**
 * Rate Limiting Utilities
 *
 * LRU cache-based sliding window rate limiter.
 * No external dependencies (Redis) required - suitable for single-server deployment.
 *
 * Features:
 * - Sliding window algorithm (more accurate than fixed windows)
 * - Memory-efficient with LRU eviction
 * - Pre-configured limiters for common use cases
 * - Rate limit headers for client feedback
 *
 * @example
 * ```typescript
 * import { authLimiter } from '@/lib/security/rate-limit';
 *
 * const result = authLimiter.check(clientIP);
 * if (!result.success) {
 *   return new Response('Too Many Requests', { status: 429 });
 * }
 * ```
 *
 * Tenancy posture: shared-by-decision for the section and per-flow limiters,
 * each keyed by the caller rather than the org and each holding its own LRU;
 * row-keyed for the two dynamic limiters (lib/tenancy/process-state.ts).
 */

import { LRUCache } from 'lru-cache';
import { SECURITY_CONSTANTS } from '@/lib/security/constants';
import { getStore } from '@/lib/security/rate-limit-stores';
import type { RateLimitStore } from '@/lib/security/rate-limit-stores';

/**
 * Options for creating a rate limiter
 */
export interface RateLimitOptions {
  /** Time window in milliseconds */
  interval: number;
  /** Maximum requests allowed per interval */
  maxRequests: number;
  /** Maximum unique tokens to track (LRU eviction after this) */
  uniqueTokenPerInterval?: number;
}

/**
 * Result of a rate limit check
 */
export interface RateLimitResult {
  /** Whether the request is allowed */
  success: boolean;
  /** Maximum requests allowed per interval */
  limit: number;
  /** Remaining requests in current window */
  remaining: number;
  /** Unix timestamp (seconds) when the window resets */
  reset: number;
}

/**
 * Rate limiter instance with check and reset methods
 */
export interface RateLimiter {
  /** Check if a request is allowed for the given token (usually IP) */
  check: (token: string) => RateLimitResult;
  /** Reset the rate limit for a token (useful for testing or admin override) */
  reset: (token: string) => void;
  /** Get current stats for a token without consuming a request */
  peek: (token: string) => RateLimitResult;
}

/**
 * Create a rate limiter with sliding window algorithm
 *
 * @param options - Rate limit configuration
 * @returns Rate limiter instance
 *
 * @example
 * ```typescript
 * const limiter = createRateLimiter({
 *   interval: 60 * 1000, // 1 minute
 *   maxRequests: 10,
 *   uniqueTokenPerInterval: 500,
 * });
 *
 * const result = limiter.check('192.168.1.1');
 * console.log(result.remaining); // 9
 * ```
 */
export function createRateLimiter(options: RateLimitOptions): RateLimiter {
  const { interval, maxRequests, uniqueTokenPerInterval } = options;

  // LRU cache stores array of request timestamps per token
  const cache = new LRUCache<string, number[]>({
    max: uniqueTokenPerInterval ?? SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
    ttl: interval,
  });

  /**
   * Get requests within the current sliding window
   */
  function getWindowRequests(token: string): number[] {
    const now = Date.now();
    const windowStart = now - interval;
    const requests = cache.get(token) ?? [];
    return requests.filter((time) => time > windowStart);
  }

  /**
   * Calculate reset time for headers
   */
  function getResetTime(): number {
    return Math.ceil((Date.now() + interval) / 1000);
  }

  return {
    check(token: string): RateLimitResult {
      const now = Date.now();
      const windowRequests = getWindowRequests(token);
      const currentCount = windowRequests.length;

      const success = currentCount < maxRequests;
      const remaining = Math.max(0, maxRequests - currentCount - (success ? 1 : 0));

      if (success) {
        // Add current request timestamp
        windowRequests.push(now);
        cache.set(token, windowRequests);
      }

      return {
        success,
        limit: maxRequests,
        remaining,
        reset: getResetTime(),
      };
    },

    reset(token: string): void {
      cache.delete(token);
    },

    peek(token: string): RateLimitResult {
      const windowRequests = getWindowRequests(token);
      const currentCount = windowRequests.length;

      return {
        success: currentCount < maxRequests,
        limit: maxRequests,
        remaining: Math.max(0, maxRequests - currentCount),
        reset: getResetTime(),
      };
    },
  };
}

// =============================================================================
// Pre-configured Rate Limiters
// =============================================================================

/**
 * Rate limiter for authentication endpoints (login, signup)
 * Limit: 5 requests per minute per IP
 *
 * @example
 * ```typescript
 * const result = authLimiter.check(request.ip);
 * if (!result.success) {
 *   logger.warn('Auth rate limit exceeded', { ip: request.ip });
 *   return rateLimitResponse(result);
 * }
 * ```
 */
export const authLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.AUTH,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for general API endpoints
 * Limit: 100 requests per minute per IP
 */
export const apiLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.API,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for password reset endpoint
 * Limit: 3 requests per 15 minutes per IP
 *
 * More restrictive due to potential for email bombing
 */
export const passwordResetLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.PASSWORD_RESET_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.PASSWORD_RESET,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for contact form submissions
 * Limit: 5 submissions per hour per IP
 *
 * Prevents spam and email bombing via contact form
 */
export const contactLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.CONTACT_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.CONTACT,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for waitlist joins (§125)
 * Limit: 5 joins per hour per IP
 *
 * The join form is public and unverified; the cap bounds how many addresses one
 * caller can put on a list. Its 429 is the same for every address, so it says
 * nothing about who is on the list.
 */
export const waitlistLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.WAITLIST_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.WAITLIST,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for waitlist invite waves (§125 t-978)
 * Limit: 5 waves per hour per admin
 *
 * A wave sends up to `WAITLIST_INVITE_WAVE_MAX` invitations in one request, so
 * `inviteLimiter` (10 per 15 minutes, one per invitation) is the wrong bound
 * for it: a wave has its own cap on rows, and this bounds how many waves.
 */
export const waitlistInviteWaveLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.WAITLIST_INVITE_WAVE_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.WAITLIST_INVITE_WAVE,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for verification email requests
 * Limit: 3 requests per 15 minutes per IP
 *
 * Same rate as password reset - prevents email bombing
 */
export const verificationEmailLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.PASSWORD_RESET_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.PASSWORD_RESET,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for core admin endpoints (user management, logs, invitations, etc.)
 * Limit: 30 requests per minute. Override with `RATE_LIMIT_ADMIN`.
 *
 * Wired into the middleware via `RATE_LIMIT_TIERS['admin']` and the
 * `/api/v1/admin/` rule in `rate-limit-policy.ts`. Route handlers should
 * NOT call `.check()` directly — the dispatcher already applied this cap.
 * See `.context/security/rate-limiting.md` for the layered model.
 */
export const adminLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.ADMIN,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for the staff org page's own reads (t-1227).
 * Limit: 120 requests per minute. Override with `RATE_LIMIT_ADMIN_ORG_READ`.
 *
 * `/admin/orgs/[id]` reads the org and seven of its sections, and each form
 * on it reloads the page after a save, so a page load spends eight requests.
 * Under the admin tier's 30 a minute, two loads and a save spent the cap.
 * Only `GET`/`HEAD` of `/api/v1/admin/orgs/[id]` and those sections land
 * here (`rate-limit-policy.ts`); every write, and every other admin route,
 * keeps the admin tier.
 *
 * Wired into the middleware via `RATE_LIMIT_TIERS['admin-org-read']`. Route
 * handlers should NOT call `.check()` directly.
 */
export const adminOrgReadLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.ADMIN_ORG_READ,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for admin/orchestration endpoints (agents, capabilities, workflows,
 * knowledge bases, executions, etc.).
 * Limit: 120 requests per minute. Override with `RATE_LIMIT_ORCH_ADMIN`.
 *
 * Looser than `adminLimiter` because the orchestration admin UI is chatty —
 * editing a workflow can fire many list/validate/preview calls in quick
 * succession.
 *
 * Wired into the middleware via `RATE_LIMIT_TIERS['orchestration']` and the
 * `/api/v1/admin/orchestration/` rule in `rate-limit-policy.ts`. Route handlers
 * should NOT call `.check()` directly — the dispatcher already applied this cap.
 */
export const orchestrationAdminLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.ORCH_ADMIN,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for the MCP transport endpoint (`/api/v1/mcp/*`).
 * Limit: 300 requests per minute. Override with `RATE_LIMIT_MCP`.
 *
 * MCP is a distinct interface from the human-facing REST API. LLM agents
 * open sessions and fire rapid tool-call sequences; 100/min (the api tier)
 * is too tight for legitimate agent workloads. Per-customer budgets are
 * enforced separately by `McpRateLimiter` inside the handler against the
 * `apiKey.rateLimit` field — this section limiter is the coarse ceiling.
 *
 * Wired into the middleware via `RATE_LIMIT_TIERS['mcp']` and the
 * `/api/v1/mcp/` rule in `rate-limit-policy.ts`, keyed by api-key (not IP)
 * so two customers sharing a NAT'd egress get independent buckets. Route
 * handlers should NOT call `.check()` directly — the dispatcher already
 * applied this cap.
 */
export const mcpLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.MCP,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for accept-invite endpoint
 * Limit: 5 attempts per 15 minutes per IP
 *
 * Prevents brute-force token guessing on public endpoint
 */
export const acceptInviteLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.PASSWORD_RESET_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.ACCEPT_INVITE,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for file uploads
 * Limit: 10 uploads per 15 minutes per IP
 *
 * Prevents storage exhaustion via rapid uploads
 */
export const uploadLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.UPLOAD_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.UPLOAD,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for invitation emails
 * Limit: 10 invitations per 15 minutes per IP
 *
 * Prevents email bombing via admin invitation endpoint
 */
export const inviteLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.INVITE_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.INVITE,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for CSP violation reports
 * Limit: 20 reports per minute per IP
 *
 * Prevents log flooding from malicious CSP report submissions
 */
export const cspReportLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.CSP_REPORT,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for audio transcription requests.
 * Limit: 10 requests per minute per user (admin) or per embed token + IP (embed).
 *
 * Audio uploads are expensive (multi-MB payloads + a billable Whisper call
 * per request) so the cap is tighter than the regular admin/consumer chat
 * limits. Tokens should be keyed as `audio:user:${userId}` for admin and
 * `audio:embed:${embedToken}:${clientIp}` for embed callers.
 */
export const audioLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.AUDIO,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for chat turns carrying image / PDF attachments.
 * Limit: 20 requests per minute per user (admin) or per embed token + IP (embed).
 *
 * Attachment-bearing turns are heavier than text-only chat (multi-MB
 * payloads + larger token usage from vision tiles), so they get their
 * own bucket. The cap is intentionally looser than audio (20 vs 10)
 * because images don't trigger a separate Whisper billing call per
 * upload; cost rolls up under the chat-completion row.
 *
 * Tokens should be keyed as `image:user:${userId}` for admin and
 * `image:embed:${embedToken}:${clientIp}` for embed callers — matching
 * the voice-input precedent so the namespaces are predictable.
 */
export const imageLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.IMAGE,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Chat stream limiter (admin) — 20 messages per minute per user ID.
 * Keyed on user ID (not IP) to catch runaway admin usage.
 */
export const chatLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.CHAT,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Consumer chat limiter — 10 messages per minute per user ID.
 * Stricter than admin to protect against end-user cost abuse.
 */
export const consumerChatLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.CONSUMER_CHAT,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for embeddable chat widget (per token + IP).
 * Stricter than consumer chat — 10 requests per minute.
 */
export const embedChatLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
  maxRequests: 10,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Synthetic case generation (admin) — 10 calls per minute per user ID.
 * Each call invokes the case-generator agent (one LLM call), so this
 * is a genuinely expensive sub-flow that warrants tighter scrutiny
 * than the default orchestration tier. Mirrors the contact/audio
 * shape: per-flow sub-cap layered on top of the section tier.
 */
export const synthesisLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
  maxRequests: 10,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Pairwise verdict runs (admin) — 5 calls per minute per user ID.
 *
 * Each call drives a judge agent across up to 100 dataset case pairs
 * (one LLM call per pair). That's an order of magnitude heavier than
 * `synthesisLimiter`'s single-call workload, so the cap is tighter.
 * The orchestration tier (120/min) already applies via the middleware;
 * this is the per-flow sub-cap layered on top.
 */
export const pairwiseVerdictLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
  maxRequests: 5,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for admin bulk-export endpoints (e.g. conversation export).
 * Limit: 10 requests per minute per user.
 *
 * Export routes are bulk reads — building a JSON/CSV file from many rows
 * is heavier than the typical orchestration list/edit operation. The
 * orchestration section tier (120/min) already applies via the middleware;
 * this per-flow sub-cap is the additive defence specifically for the
 * expensive read pattern. Keyed on the admin user ID via
 * `export:user:${session.user.id}` so two admins in the same office don't
 * share a bucket.
 */
export const exportLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.EXPORT,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for the Document Clean Up section-refine endpoint (the
 * inline editor's "refine with AI" action).
 * Limit: 12 requests per minute per user.
 *
 * This route calls the LLM provider directly rather than going through the
 * capability dispatcher, so it doesn't inherit the `rewrite_section_with_llm`
 * capability's own 12/min limit (see `prisma/seeds/019-cleanup-capabilities.ts`).
 * This sub-cap gives the two paths parity. Keyed on the admin user ID via
 * `cleanup-refine:user:${session.user.id}`.
 */
export const cleanupRefineLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.CLEANUP_REFINE,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for saving or testing an org's own AI key (§137 t-1045).
 * Limit: 10 per minute per org.
 *
 * Each save and each test makes one vendor call on the key, and the section
 * cap would let a script try 100 keys a minute against a vendor through the
 * page. Saves and tests are separate buckets, each keyed per org
 * (`provider-key-save:org:<orgId>`, `provider-key-test:org:<orgId>`): several
 * admins of one org share each, and testing never uses up the org's chance to
 * replace a leaked key.
 */
export const providerKeyTestLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.PROVIDER_KEY_TEST,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Rate limiter for claiming an org subdomain (§140 t-1136).
 * Limit: 10 per hour per org.
 *
 * A refusal names only its class, but each claim is still one guess at the
 * reserved and blocked lists, and the section cap would allow 100 a minute.
 * Keyed per org (`subdomain-claim:org:<orgId>`), so every admin of one org
 * shares the bucket. Only claims count: releasing and choosing a primary do
 * not probe anything.
 */
export const subdomainClaimLimiter = createRateLimiter({
  interval: 60 * 60 * 1000,
  maxRequests: SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.SUBDOMAIN_CLAIM,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

/**
 * Inbound trigger limiter — 60 requests per minute per (channel + remote IP).
 * Slack can burst on app-mention storms; Postmark inbound is steadier. The
 * limit lives above expected steady traffic but caps runaway loops or
 * misconfigured pollers.
 */
export const inboundLimiter = createRateLimiter({
  interval: SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL,
  maxRequests: 60,
  uniqueTokenPerInterval: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
});

// =============================================================================
// Rate-Limit Tier Registry
// =============================================================================

/**
 * Named tiers consumed by the rate-limit middleware
 * (`lib/security/rate-limit-middleware.ts`) via the policy table at
 * `lib/security/rate-limit-policy.ts`.
 *
 * Tiers are *section-level* caps. Each tier corresponds to one limiter
 * instance and one rate. The middleware picks a tier for every API request
 * based on the path; per-flow tighter caps (chat-stream, audio, image, upload,
 * invite, password-reset) stay in the route handler as additive checks against
 * their own dedicated limiters — they're not tiers.
 *
 * - `'admin'` — core admin endpoints (users, logs, invitations, feature flags, stats). 30/min.
 * - `'admin-org-read'` — the staff org page's own reads: `GET`/`HEAD` of one org and the
 *   sections its page loads (t-1227). 120/min per staff member; writes keep `'admin'`.
 * - `'orchestration'` — admin/orchestration UI (agents, workflows, knowledge, executions). 120/min.
 * - `'api'` — general authenticated API + consumer surfaces. 100/min.
 * - `'mcp'` — MCP transport endpoint (LLM-agent tool calls). 300/min per api-key.
 * - `'auth'` — authentication endpoints (login, signup, password reset). 5/min per IP.
 *
 * Add new BUILT-IN tiers here, add a matching entry to {@link RATE_LIMIT_TIERS},
 * then reference the tier from `RATE_LIMIT_POLICY`. Downstream apps/forks do NOT
 * edit this union — they register their own section tiers at runtime via
 * {@link registerRateLimitTier} and reference them from app policy rules
 * registered through `registerRateLimitRule` (see `rate-limit-policy.ts`).
 */
export type RateLimitTier = 'admin' | 'admin-org-read' | 'orchestration' | 'api' | 'mcp' | 'auth';

/**
 * Resolve a tier name to its concrete limiter instance.
 *
 * Consumed by the rate-limit middleware. Route handlers should not read this
 * directly — let the middleware do tier resolution from the policy table.
 *
 * Typed `Readonly<…>` so a property reassignment (e.g.
 * `RATE_LIMIT_TIERS.admin = newLimiter`) is a compile error. `tierRegistry`
 * snapshots the SAME instances at module load; a silent reassignment here
 * wouldn't propagate to `resolveRateLimitTier`, so the type forbids it. Tests
 * mutate state on the existing limiter via `.reset(key)`, which is unaffected.
 */
export const RATE_LIMIT_TIERS: Readonly<Record<RateLimitTier, RateLimiter>> = {
  admin: adminLimiter,
  'admin-org-read': adminOrgReadLimiter,
  orchestration: orchestrationAdminLimiter,
  api: apiLimiter,
  mcp: mcpLimiter,
  auth: authLimiter,
};

// =============================================================================
// App-Extensible Tier Registry (fork-readiness seam 13)
// =============================================================================

/**
 * Combined tier lookup: Sunrise's built-in tiers plus any tiers an app/fork
 * registers via {@link registerRateLimitTier}. Seeded from {@link RATE_LIMIT_TIERS}
 * so the built-ins are always resolvable; the Map holds the SAME limiter
 * instances, so resetting `RATE_LIMIT_TIERS.admin` (e.g. in tests) and
 * resolving `'admin'` here observe one shared bucket.
 */
const tierRegistry = new Map<string, RateLimiter>(Object.entries(RATE_LIMIT_TIERS));

/**
 * Register an app-defined section tier so the rate-limit middleware can resolve
 * it for app-registered policy rules (see `registerRateLimitRule` in
 * `lib/security/rate-limit-policy.ts`).
 *
 * Apps own their tiers; Sunrise owns the built-ins. Registration therefore
 * REJECTS any name that collides with a built-in tier or a previously
 * registered app tier — silently shadowing `'admin'` (30/min) with a looser
 * app limiter would be a security regression, so we throw instead.
 *
 * Intended to run once at startup (module import side-effect or an explicit
 * bootstrap call) before the first request is served.
 *
 * @throws if `name` is empty, a built-in tier, or already registered.
 */
export function registerRateLimitTier(name: string, limiter: RateLimiter): void {
  if (!name) {
    throw new Error('registerRateLimitTier: tier name must be a non-empty string.');
  }
  // Use `Object.hasOwn` (not `in`) so prototype-chain keys like `'toString'` /
  // `'constructor'` don't spuriously match the built-in guard — and compare
  // case-insensitively against the (all-lowercase) built-in names so a
  // confusable like `'Admin'` cannot register as a separate tier that
  // operators reading logs would mistake for the real `admin` cap.
  const normalized = name.toLowerCase();
  if (Object.hasOwn(RATE_LIMIT_TIERS, normalized)) {
    throw new Error(
      `registerRateLimitTier: "${name}" collides with built-in Sunrise tier "${normalized}" ` +
        '(comparison is case-insensitive to prevent confusable shadows). ' +
        'Choose an app-specific tier name.'
    );
  }
  // Idempotent when the SAME limiter instance is re-registered. Next.js HMR
  // re-evaluates the middleware module on file changes, which re-runs
  // `registerAppRateLimits()` — without this, a second registration would
  // throw "already registered" and 500 the dev server until a full restart.
  // A DIFFERENT limiter for the same name is still a genuine duplicate (a
  // fork pushing two distinct buckets under one tier) and throws.
  const existing = tierRegistry.get(name);
  if (existing !== undefined) {
    if (existing === limiter) return;
    throw new Error(
      `registerRateLimitTier: tier "${name}" is already registered with a different limiter ` +
        'instance. Re-registration is only idempotent for the same limiter reference; supplying a ' +
        'second limiter would silently keep one bucket and discard the other.'
    );
  }
  tierRegistry.set(name, limiter);
}

/**
 * Resolve a tier name (built-in OR app-registered) to its limiter instance.
 * Returns `undefined` for unknown names — the middleware treats that as
 * "no limiter" and logs a warning rather than failing the request.
 *
 * The rate-limit middleware uses this instead of indexing {@link RATE_LIMIT_TIERS}
 * directly so app-registered tiers resolve alongside the built-ins.
 */
export function resolveRateLimitTier(name: string): RateLimiter | undefined {
  return tierRegistry.get(name);
}

/**
 * Test-only: drop all app-registered tiers, restoring the registry to the
 * built-in {@link RATE_LIMIT_TIERS} set. Production code never calls this —
 * registration is a one-time startup action. Exposed so tests that register
 * tiers can isolate themselves without `vi.resetModules()` gymnastics.
 */
export function __resetAppRateLimitTiers(): void {
  for (const key of tierRegistry.keys()) {
    if (!(key in RATE_LIMIT_TIERS)) tierRegistry.delete(key);
  }
}

// =============================================================================
// Dynamic Rate Limiter Factory
// =============================================================================

/**
 * A dynamic rate limiter whose per-token limit can be overridden at check time.
 *
 * Used for per-agent and per-API-key rate limiting where different entities
 * have different RPM limits configured in the database.
 */
export interface DynamicRateLimiter {
  /**
   * Check if a request is allowed for the given token.
   *
   * @param token - Unique key (e.g., `${agentId}:${userId}`)
   * @param customRpm - Override the default RPM for this token. When null/undefined, uses the default.
   */
  check: (token: string, customRpm?: number | null) => RateLimitResult;
  /** Reset the rate limit for a token. */
  reset: (token: string) => void;
}

/**
 * Create a dynamic rate limiter that supports per-token RPM overrides.
 *
 * Unlike `createRateLimiter`, this factory creates a single LRU cache but
 * allows each `check()` call to specify a custom `maxRequests` value. This
 * lets per-agent or per-API-key limits be read from the database without
 * creating a separate limiter instance for each entity.
 *
 * @param namespace - Prefix for log messages / debugging
 * @param defaultRpm - Default requests per minute when no custom limit is set
 *
 * @example
 * ```typescript
 * const agentLimiter = createDynamicLimiter('agent-chat', 10);
 *
 * // Use global default (10 RPM)
 * const r1 = agentLimiter.check('agent123:user456');
 *
 * // Use per-agent override (50 RPM)
 * const r2 = agentLimiter.check('agent789:user456', 50);
 * ```
 */
export function createDynamicLimiter(_namespace: string, defaultRpm: number): DynamicRateLimiter {
  const interval = SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL; // 1 minute

  const cache = new LRUCache<string, number[]>({
    max: SECURITY_CONSTANTS.RATE_LIMIT.MAX_UNIQUE_TOKENS,
    ttl: interval,
  });

  function getWindowRequests(token: string): number[] {
    const now = Date.now();
    const windowStart = now - interval;
    const requests = cache.get(token) ?? [];
    return requests.filter((time) => time > windowStart);
  }

  function getResetTime(): number {
    return Math.ceil((Date.now() + interval) / 1000);
  }

  return {
    check(token: string, customRpm?: number | null): RateLimitResult {
      const maxRequests = customRpm ?? defaultRpm;
      const now = Date.now();
      const windowRequests = getWindowRequests(token);
      const currentCount = windowRequests.length;

      const success = currentCount < maxRequests;
      const remaining = Math.max(0, maxRequests - currentCount - (success ? 1 : 0));

      if (success) {
        windowRequests.push(now);
        cache.set(token, windowRequests);
      }

      return {
        success,
        limit: maxRequests,
        remaining,
        reset: getResetTime(),
      };
    },

    reset(token: string): void {
      cache.delete(token);
    },
  };
}

/**
 * Per-agent rate limiter for consumer chat.
 *
 * Keyed on `${agentId}:${userId}`. The `customRpm` parameter accepts the
 * agent's `rateLimitRpm` field — when null, falls back to the consumer
 * chat default (10 RPM).
 */
export const agentChatLimiter = createDynamicLimiter(
  'agent-chat',
  SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.CONSUMER_CHAT
);

/**
 * Per-API-key rate limiter for webhook triggers.
 *
 * Keyed on the API key hash. The `customRpm` parameter accepts the
 * key's `rateLimitRpm` field — when null, falls back to the general
 * API default (100 RPM).
 */
export const apiKeyChatLimiter = createDynamicLimiter(
  'api-key',
  SECURITY_CONSTANTS.RATE_LIMIT.LIMITS.API
);

// =============================================================================
// Store-Backed Rate Limiters (async — for distributed deployments)
// =============================================================================

/**
 * Async rate limiter backed by the pluggable store (`RATE_LIMIT_STORE`).
 *
 * Use this when you need distributed rate limiting across multiple
 * server instances (Redis). For single-server deployments, the store
 * defaults to in-memory and behaves identically to the sync variants.
 *
 * Existing sync `createRateLimiter` instances continue to work for
 * single-server deployments with no code changes.
 */
export interface AsyncRateLimiter {
  check: (token: string) => Promise<RateLimitResult>;
  reset: (token: string) => Promise<void>;
  peek: (token: string) => Promise<RateLimitResult>;
}

/**
 * Create an async rate limiter backed by the configured store.
 *
 * @param options - Same options as `createRateLimiter`
 * @param store - Optional store override (defaults to `getStore()`)
 */
export function createAsyncRateLimiter(
  options: RateLimitOptions,
  store?: RateLimitStore
): AsyncRateLimiter {
  const { interval, maxRequests } = options;
  const resolvedStore = store ?? getStore();

  function getResetTime(): number {
    return Math.ceil((Date.now() + interval) / 1000);
  }

  return {
    async check(token: string): Promise<RateLimitResult> {
      const entry = await resolvedStore.increment(token, interval);
      // <= not < because increment() returns count-after-add; sync path uses < on count-before-add
      const success = entry.count <= maxRequests;
      const remaining = Math.max(0, maxRequests - entry.count);

      return {
        success,
        limit: maxRequests,
        remaining,
        reset: getResetTime(),
      };
    },

    async reset(token: string): Promise<void> {
      await resolvedStore.reset(token);
    },

    async peek(token: string): Promise<RateLimitResult> {
      const entry = await resolvedStore.peek(token, interval);
      const count = entry?.count ?? 0;

      return {
        success: count < maxRequests,
        limit: maxRequests,
        remaining: Math.max(0, maxRequests - count),
        reset: getResetTime(),
      };
    },
  };
}

/**
 * Async dynamic rate limiter backed by the configured store.
 *
 * Like `createDynamicLimiter` but uses the pluggable store for
 * distributed deployments.
 */
export interface AsyncDynamicRateLimiter {
  check: (token: string, customRpm?: number | null) => Promise<RateLimitResult>;
  reset: (token: string) => Promise<void>;
}

export function createAsyncDynamicLimiter(
  _namespace: string,
  defaultRpm: number,
  store?: RateLimitStore
): AsyncDynamicRateLimiter {
  const interval = SECURITY_CONSTANTS.RATE_LIMIT.DEFAULT_INTERVAL;
  const resolvedStore = store ?? getStore();

  function getResetTime(): number {
    return Math.ceil((Date.now() + interval) / 1000);
  }

  return {
    async check(token: string, customRpm?: number | null): Promise<RateLimitResult> {
      const maxRequests = customRpm ?? defaultRpm;
      const entry = await resolvedStore.increment(token, interval);
      // <= not < because increment() returns count-after-add; sync path uses < on count-before-add
      const success = entry.count <= maxRequests;
      const remaining = Math.max(0, maxRequests - entry.count);

      return {
        success,
        limit: maxRequests,
        remaining,
        reset: getResetTime(),
      };
    },

    async reset(token: string): Promise<void> {
      await resolvedStore.reset(token);
    },
  };
}

// =============================================================================
// Response Helpers
// =============================================================================

/**
 * Generate rate limit headers for HTTP response
 *
 * @param result - Rate limit check result
 * @returns Headers object to merge with response
 *
 * @example
 * ```typescript
 * const result = apiLimiter.check(ip);
 * const headers = getRateLimitHeaders(result);
 * return new Response(body, { headers });
 * ```
 */
export function getRateLimitHeaders(result: RateLimitResult): Record<string, string> {
  return {
    'X-RateLimit-Limit': String(result.limit),
    'X-RateLimit-Remaining': String(result.remaining),
    'X-RateLimit-Reset': String(result.reset),
  };
}

/**
 * Create a 429 Too Many Requests response
 *
 * @param result - Rate limit check result
 * @returns Response with proper headers and body
 *
 * @example
 * ```typescript
 * const result = authLimiter.check(ip);
 * if (!result.success) {
 *   return createRateLimitResponse(result);
 * }
 * ```
 */
export function createRateLimitResponse(result: RateLimitResult): Response {
  const retryAfterSeconds = Math.max(1, result.reset - Math.floor(Date.now() / 1000));

  return new Response(
    JSON.stringify({
      success: false,
      error: {
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many requests. Please try again later.',
      },
    }),
    {
      status: 429,
      headers: {
        'Content-Type': 'application/json',
        'Retry-After': String(retryAfterSeconds),
        ...getRateLimitHeaders(result),
      },
    }
  );
}
