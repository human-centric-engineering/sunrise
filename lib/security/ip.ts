/**
 * Client IP Extraction
 *
 * Consolidated utility for extracting client IP addresses from requests.
 * Used primarily for rate limiting and security logging.
 *
 * Validates extracted values to prevent arbitrary string injection
 * that could bypass rate limiting (e.g., attacker sends a unique
 * X-Forwarded-For value with each request to get a fresh rate limit bucket).
 *
 * Typed against `{ headers: Headers }` — the only part of the request it
 * reads — so it accepts a `NextRequest`, a plain `Request`, or anything
 * headers-bearing. That is deliberate: rate-limit key resolvers
 * (`registerRateLimitKeyResolver`) receive a plain `Request`, and this is the
 * validated IP primitive they should use instead of parsing a raw forwarding
 * header themselves — both for the `null` fallback bucket and wherever an
 * identifier legitimately includes the IP. It does NOT make an unverified
 * identifier safe: compositing bounds who shares a bucket, not how many
 * buckets one caller can mint. See {@link RateLimitKeyResolver}.
 *
 * IMPORTANT: In production, ensure your reverse proxy (nginx, Cloudflare, etc.)
 * strips and re-sets the X-Forwarded-For header to prevent client spoofing.
 * Without this, clients can still send valid-looking IPs to bypass rate limits.
 *
 * A server page's call to its own API (`serverFetch`) arrives from the server,
 * not the visitor, so its forwarding headers name the server. `serverFetch`
 * therefore sends the visitor's IP in {@link SELF_CALL_IP_HEADER}, signed with
 * a key derived from `BETTER_AUTH_SECRET`, and `getClientIP` takes it before
 * the forwarding headers when, and only when, the signature verifies and it
 * has not expired (#967).
 *
 * @example
 * ```typescript
 * import { getClientIP } from '@/lib/security/ip';
 *
 * export async function POST(request: NextRequest) {
 *   const clientIP = getClientIP(request);
 *   const result = rateLimiter.check(clientIP);
 *   // ...
 * }
 * ```
 */

import { createHmac, timingSafeEqual } from 'crypto';
import { z } from 'zod';
import { env } from '@/lib/env';

/** Fallback IP for development / when no valid IP is found */
const DEFAULT_IP = '127.0.0.1';

/**
 * Basic IPv4 format validation.
 * Matches patterns like "192.168.1.1" or "10.0.0.1".
 * Does not validate octet ranges (0-255) — this is intentional since
 * the goal is to reject non-IP strings, not validate routable addresses.
 */
const IPV4_PATTERN = /^(\d{1,3}\.){3}\d{1,3}$/;

/**
 * Basic IPv6 format validation.
 * Matches hex groups separated by colons, including compressed forms (::).
 */
const IPV6_PATTERN = /^[0-9a-fA-F:]+$/;

/**
 * Validate that a string looks like an IP address.
 *
 * Prevents arbitrary strings (e.g., "malicious-payload") from being
 * used as rate limit keys, which would give each crafted value its
 * own rate limit bucket.
 */
export function isValidIP(value: string): boolean {
  return IPV4_PATTERN.test(value) || IPV6_PATTERN.test(value);
}

/**
 * The header a server self-call carries the visitor's IP in (#967). Its value
 * is `<base64url payload>.<base64url HMAC>`; anything that does not verify is
 * ignored, so a client sending it gains nothing.
 */
export const SELF_CALL_IP_HEADER = 'x-sunrise-client-ip';

/**
 * A signed visitor IP is accepted for more than 30 seconds and at most 60,
 * since its expiry is rounded to a 30-second step. A self-call
 * is sent the moment it is signed, so this only has to cover clock skew
 * between instances.
 *
 * It also bounds replay. The value is tied to no request, so whoever captured
 * one (a front proxy's header log, say) could send it from anywhere until it
 * expires, and each request would be charged to that visitor's bucket: they
 * could spend the visitor's allowance, but not choose another IP or escape
 * their own cap.
 *
 * The expiry is rounded to this step so that every self-call a render makes
 * within one step sends the same header value. Next keys its fetch dedupe and
 * data cache on the request headers; a millisecond expiry would make two
 * identical `serverFetch` calls miss each other, and charge the visitor twice.
 */
const SELF_CALL_IP_STEP_MS = 30_000;

const SELF_CALL_IP_TYPE = 'self-call-ip';

const selfCallPayloadSchema = z.object({
  typ: z.literal(SELF_CALL_IP_TYPE),
  ip: z.string(),
  exp: z.number(),
});

/**
 * The HMAC key, derived from `BETTER_AUTH_SECRET` under its own label so a
 * signature made for this header can never verify as any other token the
 * secret signs (waitlist links, storage URLs, approval tokens), nor the
 * reverse.
 */
let cachedSelfCallIpKey: { secret: string; key: Buffer } | null = null;

function selfCallIpKey(): Buffer {
  const secret = env.BETTER_AUTH_SECRET;
  if (cachedSelfCallIpKey?.secret !== secret) {
    const key = createHmac('sha256', secret).update('sunrise:self-call-ip:v1').digest();
    cachedSelfCallIpKey = { secret, key };
  }
  return cachedSelfCallIpKey.key;
}

function signSelfCallPayload(payloadJson: string): string {
  return createHmac('sha256', selfCallIpKey()).update(payloadJson, 'utf8').digest('base64url');
}

/**
 * Sign the visitor's IP for a server self-call. Server-only: `serverFetch`
 * calls it with the IP of the request being rendered.
 *
 * @param ip - The visitor's IP, as {@link getClientIP} read it
 * @param now - Current time in ms (tests)
 * @returns The {@link SELF_CALL_IP_HEADER} value
 */
export function signSelfCallIP(ip: string, now: number = Date.now()): string {
  const payloadJson = JSON.stringify({
    typ: SELF_CALL_IP_TYPE,
    ip,
    // The end of the step after next: every value signed within one step
    // carries the same expiry, between one and two steps away.
    exp: (Math.floor(now / SELF_CALL_IP_STEP_MS) + 2) * SELF_CALL_IP_STEP_MS,
  });
  return `${Buffer.from(payloadJson, 'utf8').toString('base64url')}.${signSelfCallPayload(payloadJson)}`;
}

/**
 * The visitor IP a {@link SELF_CALL_IP_HEADER} value carries, or `null` when
 * it is not one this server signed, has expired, or names something that is
 * not an IP.
 *
 * @param value - The header value, as received
 * @param now - Current time in ms (tests)
 */
export function verifySelfCallIP(value: string, now: number = Date.now()): string | null {
  const dot = value.indexOf('.');
  if (dot <= 0) return null;
  const payloadJson = Buffer.from(value.slice(0, dot), 'base64url').toString('utf8');
  const given = Buffer.from(value.slice(dot + 1), 'utf8');
  const expected = Buffer.from(signSelfCallPayload(payloadJson), 'utf8');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

  let raw: unknown;
  try {
    raw = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  const parsed = selfCallPayloadSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { ip, exp } = parsed.data;
  if (exp < now || !isValidIP(ip)) return null;
  return ip;
}

/**
 * Extract client IP address from a NextRequest.
 *
 * Checks, in priority order:
 * 0. {@link SELF_CALL_IP_HEADER} — only when its signature verifies: a
 *    server page's call to its own API, carrying the visitor's IP (#967)
 * 1. `X-Forwarded-For` — most common (load balancers, reverse proxies)
 * 2. `X-Real-IP` — nginx default
 *
 * Falls back to `127.0.0.1` if no valid IP is found in headers.
 *
 * @param request - Anything headers-bearing (`NextRequest`, plain `Request`)
 * @returns Client IP address string
 */
export function getClientIP(request: { headers: Headers }): string {
  const signed = request.headers.get(SELF_CALL_IP_HEADER);
  if (signed) {
    const ip = verifySelfCallIP(signed);
    if (ip) return ip;
  }

  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    // X-Forwarded-For format: "client, proxy1, proxy2"
    // The first entry is the original client IP
    const ip = forwarded.split(',')[0].trim();
    if (isValidIP(ip)) return ip;
  }

  const realIP = request.headers.get('x-real-ip');
  if (realIP) {
    const ip = realIP.trim();
    if (isValidIP(ip)) return ip;
  }

  return DEFAULT_IP;
}
