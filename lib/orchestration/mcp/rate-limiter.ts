/**
 * MCP Rate Limiter
 *
 * Per-key rate limiting wrapping the existing createRateLimiter utility.
 * Lazily creates per-key instances keyed by apiKeyId, or by apiKeyId and tool
 * slug for a tool's own limit (t-1278).
 *
 * Platform-agnostic: no Next.js imports.
 */

import { LRUCache } from 'lru-cache';
import {
  createRateLimiter,
  type RateLimiter,
  type RateLimitResult,
} from '@/lib/security/rate-limit';

const WINDOW_MS = 60_000; // 1 minute

/**
 * The most limits counted at once: one for each key, and one for each key and
 * limited tool, used in the last minute. Past it the least recently used
 * starts its count again.
 */
const MAX_LIMITERS = 10_000;

export class McpRateLimiter {
  // One left alone for a whole window has nothing left to count, so it is let go.
  private limiters = new LRUCache<string, { limiter: RateLimiter; maxRequests: number }>({
    max: MAX_LIMITERS,
    ttl: WINDOW_MS,
    updateAgeOnGet: true,
  });

  /**
   * Check rate limit for a given API key.
   *
   * @param id - The API key's id, or the key's and a tool's
   * @param maxRequests - Requests per minute allowed
   */
  check(id: string, maxRequests: number): RateLimitResult {
    const entry = this.limiters.get(id);

    if (entry && entry.maxRequests === maxRequests) {
      return entry.limiter.check(id);
    }

    // Create or replace limiter if max changed
    const limiter = createRateLimiter({
      interval: WINDOW_MS,
      maxRequests,
      // It only ever counts this one id.
      uniqueTokenPerInterval: 1,
    });
    this.limiters.set(id, { limiter, maxRequests });
    return limiter.check(id);
  }

  /** Reset all limiters (for testing) */
  clear(): void {
    this.limiters.clear();
  }
}
