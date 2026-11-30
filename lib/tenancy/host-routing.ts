/**
 * Host → org: which org a request's hostname names (§140 t-1138).
 *
 * The one module that decides it. `proxy.ts` asks it before anything renders,
 * for the redirects, 404s and 503s an org host needs; the server asks it again
 * through `requestOrg()` (`lib/tenancy/request-org.ts`), because the proxy does
 * not see every path, so no server code takes the host's org from a header.
 * The binding spec is `.context/tenancy/domains.md`, "Where a host becomes an
 * org".
 *
 * Three rules shape it:
 *
 * 1. **A host names at most one org, and only one that holds it now.** Only a
 *    LIVE name of an ACTIVE org answers. A held, released or unknown name, or a
 *    suspended org's, is "no such host", a 404.
 * 2. **A failed lookup never falls back.** It throws {@link HostLookupError}
 *    (503), and is never cached. This is deliberately not the fork resolver's
 *    null-on-error shape (`lib/tenancy/resolver.ts`): that is fine for an
 *    optional hint, not for a hostname, where "no answer" would serve the
 *    session's org under another org's name.
 * 3. **Off unless configured.** With `ORG_SUBDOMAINS_PARENT` unset, or at
 *    `TENANCY_MODE=single`, every host classifies as it would have before and
 *    nothing is read.
 *
 * The host is the `Host` header, lower-cased, without its port or a trailing
 * dot. `X-Forwarded-Host` is never read: a client can set it.
 *
 * Tenancy posture: row-keyed. The cache maps a subdomain name, unique across
 * the install, to the one org that holds it; see `lib/tenancy/process-state.ts`.
 */

import { LRUCache } from 'lru-cache';

import { APIError } from '@/lib/api/errors';
import { prisma } from '@/lib/db/client';
import { env } from '@/lib/env';
import { isMultiTenant, runAsCredentialLookup } from '@/lib/tenancy/context';
import { isValidSubdomainLabel } from '@/lib/tenancy/subdomain-names';

/**
 * The request header the proxy writes with the kind of host a request came
 * in on. A hint for logging and rendering only: nothing decides access from
 * it, and the proxy strips any inbound copy.
 */
export const HOST_KIND_HEADER_NAME = 'x-sunrise-host-kind';

/**
 * What kind of host a request came in on. `install` is the host of
 * `BETTER_AUTH_URL`; `subdomain` is a live org subdomain; `other` is any other
 * host, handled as it always was (the bare parent, `www.<parent>`, a
 * provider's own host).
 */
export type HostKind = 'install' | 'subdomain' | 'other';

/**
 * The org a request is for, as the platform resolved it, passed to the
 * fork's `resolveAppFrameAncestors(request, context)` so a fork never reads
 * the org from the inbound request's headers. `orgId` is the host's org on an
 * org host, the fork resolver's answer on any other host, and `null` when
 * neither names one.
 */
export interface ResolvedRequestOrg {
  orgId: string | null;
  hostKind: HostKind;
}

/** How long a found answer is kept, per process. */
export const HOST_FOUND_TTL_MS = 30_000;

/** How long a not-found answer is kept, so asking for the same unknown name again is not a read each time. */
export const HOST_NOT_FOUND_TTL_MS = 10_000;

/** The most hosts the cache holds; the least recently used goes first. */
export const HOST_CACHE_MAX_ENTRIES = 10_000;

/** How long a client should wait before asking again after a failed lookup's 503. */
export const HOST_LOOKUP_RETRY_AFTER_SECONDS = 5;

/** A lookup slower than this is a failed lookup: a 503, not a hung request. */
export const HOST_LOOKUP_TIMEOUT_MS = 3_000;

/**
 * The lookup could not be made: the database read failed or timed out. A 503
 * with `Retry-After`, never the install's pages and never the session's org.
 */
export class HostLookupError extends APIError {
  constructor(
    public readonly host: string,
    public readonly reason: string
  ) {
    super(
      'This address could not be checked just now. Try again shortly.',
      'HOST_UNAVAILABLE',
      503
    );
    this.name = 'HostLookupError';
    // `handleAPIError` sends these, so a guarded route's 503 says when to retry.
    this.headers = {
      'Retry-After': String(HOST_LOOKUP_RETRY_AFTER_SECONDS),
      'Cache-Control': 'no-store',
    };
  }
}

/** The routing configuration, read from the environment unless a test passes one. */
export interface HostRoutingConfig {
  /** The parent domain org subdomains sit under, or `null` when routing is off. */
  parent: string | null;
  /** The install's own host, from `BETTER_AUTH_URL`. */
  installHost: string | null;
}

/**
 * What the host is, before any lookup. `subdomain` carries the label to look
 * up; `not-an-org` is a host under the parent that can never name an org (two
 * or more labels deep, or a label no org could hold), a 404 with no read.
 */
export type HostClass =
  | { kind: 'install' }
  | { kind: 'other' }
  | { kind: 'subdomain'; host: string; name: string }
  | { kind: 'not-an-org'; host: string };

/**
 * What the host names, after the lookup. `install` and `other` mean "not an
 * org host: handle the request as before". `unknown` is a 404.
 */
export type HostOrgAnswer =
  | { kind: 'install' }
  | { kind: 'other' }
  | { kind: 'org'; orgId: string; hostKind: 'subdomain'; host: string; name: string }
  | { kind: 'unknown'; host: string };

/**
 * A `Host` header as a bare host: lower-cased, without the port or a trailing
 * dot. `null` for a missing or empty header. An IPv6 literal keeps its
 * brackets, so it never looks like a name under any parent.
 */
export function normaliseHost(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let host = raw.trim().toLowerCase();
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    host = end === -1 ? host : host.slice(0, end + 1);
  } else {
    const colon = host.indexOf(':');
    if (colon !== -1) host = host.slice(0, colon);
  }
  host = host.replace(/\.+$/, '');
  return host || null;
}

/** The host of a URL, normalised as {@link normaliseHost} does; `null` when it does not parse. */
function hostOfUrl(url: string): string | null {
  try {
    return normaliseHost(new URL(url).host);
  } catch {
    return null;
  }
}

/**
 * The configuration in force: the parent only when `ORG_SUBDOMAINS_PARENT` is
 * set and the install is `multi`. Org subdomains pick one org among several,
 * and at `single` every member's org is the install org, whose membership the
 * entry rule projects rather than reads.
 */
export function hostRoutingConfig(): HostRoutingConfig {
  const parent = env.ORG_SUBDOMAINS_PARENT ? normaliseHost(env.ORG_SUBDOMAINS_PARENT) : null;
  return {
    parent: parent && isMultiTenant() ? parent : null,
    installHost: hostOfUrl(env.BETTER_AUTH_URL),
  };
}

/** Whether org subdomains route: `ORG_SUBDOMAINS_PARENT` is set and the install is `multi`. */
export function isHostRoutingEnabled(config: HostRoutingConfig = hostRoutingConfig()): boolean {
  return config.parent !== null;
}

/**
 * Classify a `Host` header, with no I/O. The install host is checked first,
 * so an install on `app.<parent>` is never taken for an org named `app`
 * (that label is reserved from claims too).
 */
export function classifyHost(
  rawHost: string | null | undefined,
  config: HostRoutingConfig = hostRoutingConfig()
): HostClass {
  const host = normaliseHost(rawHost);
  if (host !== null && host === config.installHost) return { kind: 'install' };
  const { parent } = config;
  if (host === null || parent === null) return { kind: 'other' };
  if (host === parent || host === `www.${parent}`) return { kind: 'other' };
  if (!host.endsWith(`.${parent}`)) return { kind: 'other' };

  const label = host.slice(0, -(parent.length + 1));
  if (label.includes('.') || !isValidSubdomainLabel(label)) return { kind: 'not-an-org', host };
  return { kind: 'subdomain', host, name: label };
}

/** A cached answer: the lookup itself, so concurrent misses share one read. */
interface CacheEntry {
  expiresAt: number;
  value: Promise<string | null>;
}

const globalForHostRouting = globalThis as unknown as {
  sunriseHostRoutingCache?: LRUCache<string, CacheEntry>;
};

// On `globalThis`, so the proxy and the server code in one process share one
// copy: a release or revocation made by a route handler drops the entry the
// proxy reads, rather than leaving it for the TTL. Bounded, because the hosts
// it is asked about come from the client.
const hostCache: LRUCache<string, CacheEntry> = (globalForHostRouting.sunriseHostRoutingCache ??=
  new LRUCache<string, CacheEntry>({ max: HOST_CACHE_MAX_ENTRIES }));

/**
 * The org that holds a subdomain name now: LIVE, and its org ACTIVE. `null`
 * for any other name. Reads under the credential-lookup scope: the row is
 * tenant-owned, and this is the read that learns which org it belongs to.
 */
async function readSubdomainOrg(name: string): Promise<string | null> {
  const row = await runAsCredentialLookup('org-subdomain-host', () =>
    prisma.orgSubdomain.findUnique({
      where: { name },
      select: { status: true, org: { select: { id: true, status: true } } },
    })
  );
  if (!row || row.status !== 'LIVE' || row.org.status !== 'ACTIVE') return null;
  return row.org.id;
}

/** `promise`, or a rejection once `ms` has passed. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`lookup took longer than ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * The org id a subdomain name resolves to, or `null` when it names none.
 * Cached per process (found 30 s, not found 10 s); a failure is never
 * cached, and throws {@link HostLookupError}.
 */
export async function lookupSubdomainOrg(
  host: string,
  name: string,
  now: number = Date.now()
): Promise<string | null> {
  const cached = hostCache.get(name);
  if (cached && cached.expiresAt > now) return cached.value;

  const entry: CacheEntry = {
    // Provisional until the answer is in: a found answer is kept longer.
    expiresAt: now + HOST_NOT_FOUND_TTL_MS,
    // The failure is a HostLookupError for every caller sharing this read,
    // not only the first, so each one answers 503 and none a bare 500.
    value: withTimeout(readSubdomainOrg(name), HOST_LOOKUP_TIMEOUT_MS).catch((error: unknown) => {
      // Never cache a failure: the next request asks again.
      if (hostCache.get(name) === entry) hostCache.delete(name);
      throw new HostLookupError(host, error instanceof Error ? error.message : String(error));
    }),
  };
  hostCache.set(name, entry);
  const orgId = await entry.value;
  if (orgId !== null) entry.expiresAt = now + HOST_FOUND_TTL_MS;
  return orgId;
}

/**
 * Drop a name's cached answer, so a change this process made is seen at once:
 * a claim or approval that makes a name live, a release, refusal, revocation
 * or erasure that ends one. Another process sees it within the TTL.
 */
export function forgetSubdomainHost(name: string): void {
  hostCache.delete(name);
}

/**
 * What a `Host` header names: `install` or `other` (handle the request as
 * before), an org, or `unknown` (a 404). Throws {@link HostLookupError} when
 * the lookup cannot be made.
 */
export async function resolveHostOrg(
  rawHost: string | null | undefined,
  config: HostRoutingConfig = hostRoutingConfig()
): Promise<HostOrgAnswer> {
  const host = classifyHost(rawHost, config);
  if (host.kind === 'install' || host.kind === 'other') return host;
  if (host.kind === 'not-an-org') return { kind: 'unknown', host: host.host };
  const orgId = await lookupSubdomainOrg(host.host, host.name);
  return orgId === null
    ? { kind: 'unknown', host: host.host }
    : { kind: 'org', orgId, hostKind: 'subdomain', host: host.host, name: host.name };
}

/** Test-only: empty the cache. */
export function __resetHostRoutingForTests(): void {
  hostCache.clear();
}
