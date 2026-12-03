/**
 * Server-side Fetch Utilities
 *
 * Helpers for server components that need to call internal API routes.
 * Handles cookie forwarding so that API routes can authenticate the request.
 *
 * @example
 * ```typescript
 * import { serverFetch } from '@/lib/api/server-fetch';
 * import type { APIResponse } from '@/types/api';
 * import type { SystemStats } from '@/types/admin';
 *
 * const res = await serverFetch('/api/v1/admin/stats');
 * const json = (await res.json()) as APIResponse<SystemStats>;
 * ```
 */

import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { cookies, headers } from 'next/headers';
import { env } from '@/lib/env';
import { getClientIP, SELF_CALL_IP_HEADER, signSelfCallIP } from '@/lib/security/ip';

export { parseApiResponse } from '@/lib/api/parse-response';

/**
 * Build the cookie header string from the current request's cookies.
 *
 * Reads the cookie store from Next.js headers and serializes
 * all cookies into a single header value.
 *
 * @returns Cookie header string (e.g. "session_token=abc; other=xyz")
 */
export async function getCookieHeader(): Promise<string> {
  const cookieStore = await cookies();
  return cookieStore
    .getAll()
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
}

/**
 * Get the base URL server components use to call this app's **own** API.
 *
 * This is an internal address, not a public one. The two diverge whenever the
 * app is reached through something the server itself cannot use:
 *
 * - A local reverse proxy terminating TLS with a certificate Node does not
 *   trust (Herd, Valet, mkcert). The browser is happy; `fetch` from the server
 *   fails with `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, and every server-rendered
 *   page that loads data comes back empty.
 * - A private network where the public hostname resolves somewhere else.
 *
 * Even when the public URL does work, routing a self-call through it is a
 * pointless round trip out to the proxy and back.
 *
 * Resolution order:
 * 1. `INTERNAL_API_URL` — explicit, wins everywhere. Set this in production if
 *    the public URL is not reachable from inside the server.
 * 2. Loopback, in development only, when the port is known. `npm run dev` sets
 *    `PORT` on the server process (see `scripts/dev-server.mjs`), so this is
 *    the normal path for a proxied local setup.
 * 3. `BETTER_AUTH_URL` — the historical behaviour, and correct whenever the
 *    public URL is reachable from the server (the usual production case).
 *
 * **Do not use this to build a URL someone else has to call** — use
 * {@link getPublicUrl} for that. This address may be loopback-only.
 *
 * @returns Base URL without trailing slash (e.g. "http://127.0.0.1:3010")
 */
export function getBaseUrl(): string {
  const explicit = env.INTERNAL_API_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, '');

  // A port that is not a plain number cannot be trusted to address this app —
  // fall through to the public URL rather than send cookie-bearing self-calls
  // to a guess. (`npm run dev -- -p 4100` also leaves PORT pointing elsewhere,
  // which is the same problem.)
  const port = process.env.PORT;
  if (process.env.NODE_ENV === 'development' && port && /^\d{1,5}$/.test(port)) {
    return `http://127.0.0.1:${port}`;
  }

  return env.BETTER_AUTH_URL;
}

/**
 * Get the app's **public** base URL — the address other people and other
 * systems reach it on.
 *
 * Use this for anything that leaves the server and must be resolvable
 * elsewhere: a webhook endpoint an operator pastes into Slack, a link in an
 * email, a URL rendered for a user to copy. {@link getBaseUrl} is the wrong
 * function for those — in development it is loopback, so the resulting URL
 * would be unreachable from anywhere but this machine.
 *
 * @returns Base URL without trailing slash (e.g. "https://app.example.com")
 */
export function getPublicUrl(): string {
  return env.BETTER_AUTH_URL;
}

/**
 * Fetch an internal API route from a server component with cookie forwarding.
 *
 * - Automatically forwards the current request's cookies
 * - Constructs absolute URL from the relative path
 * - Disables caching by default (server components should see fresh data)
 *
 * @param path - Relative API path (e.g. "/api/v1/admin/stats")
 * @param init - Optional fetch init (merged with cookie headers)
 * @returns Fetch Response
 *
 * @example
 * ```typescript
 * // Simple GET
 * const res = await serverFetch('/api/v1/admin/stats');
 *
 * // With query params
 * const res = await serverFetch('/api/v1/users?limit=20&sortBy=createdAt');
 *
 * // POST with body
 * const res = await serverFetch('/api/v1/users/invite', {
 *   method: 'POST',
 *   headers: { 'Content-Type': 'application/json' },
 *   body: JSON.stringify({ email: 'user@example.com' }),
 * });
 * ```
 */
export async function serverFetch(path: string, init?: RequestInit): Promise<Response> {
  const cookieHeader = await getCookieHeader();
  const baseUrl = getBaseUrl();

  // The self-call comes from this server, so its forwarding headers name the
  // server, and every signed-out visitor would share the server's rate-limit
  // bucket. Carry the visitor's IP, signed, so the API keys on theirs (#967).
  const visitorIp = signSelfCallIP(getClientIP({ headers: await headers() }));

  // On an org subdomain the self-call must be for that org (§140 t-1139).
  const orgHost = await currentOrgHost();
  // Through the public URL, call the org host's own address: DNS and the
  // wildcard certificate cover it, so TLS names the host the request is for.
  // Sending another host's Host over the install host's TLS is refused by
  // many front ends (421 Misdirected Request).
  const base = orgHost ? orgHostBase(baseUrl, orgHost) : baseUrl;

  // A Headers object, whatever shape the caller passed (a plain object, a
  // Headers, a tuple list), so names match whatever their case: the caller's
  // cookie wins, and a copy of the signed header in any spelling is replaced.
  const requestHeaders = new Headers(init?.headers);
  if (!requestHeaders.has('cookie')) requestHeaders.set('cookie', cookieHeader);
  requestHeaders.set(SELF_CALL_IP_HEADER, visitorIp);

  if (orgHost && base === baseUrl) {
    return requestWithHost(
      `${baseUrl}${path}`,
      orgHost,
      init?.method ?? 'GET',
      requestHeaders,
      init?.body,
      init?.signal
    );
  }

  return fetch(`${base}${path}`, {
    ...init,
    headers: requestHeaders,
    cache: init?.cache ?? 'no-store',
  });
}

/**
 * The base a self-call on an org host is sent to. When the base is the
 * install's public URL, the org host's own public origin (same scheme and
 * port); otherwise, an internal address that cannot be reached by the org's
 * name (loopback, `INTERNAL_API_URL`), the base unchanged, and the caller
 * sends the org host's `Host` to it.
 */
function orgHostBase(baseUrl: string, orgHost: string): string {
  const publicUrl = env.BETTER_AUTH_URL.replace(/\/+$/, '');
  if (baseUrl.replace(/\/+$/, '') !== publicUrl) return baseUrl;
  const { protocol, pathname } = new URL(publicUrl);
  // An install served under a path keeps it on the org host too.
  return `${protocol}//${orgHost}${pathname.replace(/\/+$/, '')}`;
}

/**
 * The `Host` to send a self-call with when the request being rendered came
 * in on an org subdomain, else `null` (§140 t-1139).
 *
 * The server works out a request's org from `Host` and never from a header
 * (`.context/tenancy/domains.md`, decision 3). A self-call to
 * {@link getBaseUrl} arrives on the install host or loopback, and the API
 * would act in the session's org: a page on `acme.example.com` would show
 * another org's data under acme's name. So the self-call carries the org
 * host's `Host`, and the proxy routes it like any request to that host,
 * membership check included. Classified without I/O: a page only renders
 * on an org host once the proxy has found the name live, and the self-call
 * is looked up again.
 *
 * Rebuilt from the normalised name and a numeric port, never copied, so a
 * `Host` carrying userinfo cannot point the self-call elsewhere.
 */
async function currentOrgHost(): Promise<string | null> {
  // Off: nothing is read, and the host-routing module (Prisma and the tenancy
  // context with it) is not loaded into every page that fetches.
  if (!env.ORG_SUBDOMAINS_PARENT) return null;
  const { classifyHost, normaliseHost } = await import('@/lib/tenancy/host-routing');
  const raw = (await headers()).get('host');
  const host = classifyHost(raw);
  if (host.kind !== 'subdomain') return null;
  const name = normaliseHost(raw);
  const port = /^[^:]+:(\d{1,5})$/.exec((raw ?? '').trim())?.[1];
  return `${name}${port ? `:${port}` : ''}`;
}

/**
 * A self-call with a `Host` of our choosing. `fetch` cannot make one: it
 * always sends the URL's own host. So this connects to `url` (TLS checked
 * against the URL's host) and sends `host` as the `Host` header.
 *
 * Takes any body `fetch` does. Not cached, like every `serverFetch`, so
 * `init.cache` and `init.next` do not apply. A 3xx comes back as it is, never
 * followed, whatever `init.redirect` says: no API route redirects, and
 * following one elsewhere would carry the member's cookies.
 * Used only for an internal address; through the public URL the org host is
 * called with `fetch` (see {@link orgHostBase}).
 */
async function requestWithHost(
  url: string,
  host: string,
  method: string,
  requestHeaders: Headers,
  body: BodyInit | null | undefined,
  signal: AbortSignal | null | undefined
): Promise<Response> {
  const target = new URL(url);
  const client = target.protocol === 'https:' ? https : http;
  // Any body fetch accepts, encoded as fetch would encode it (the
  // Content-Type of a URLSearchParams or FormData body included).
  const prepared =
    body === undefined || body === null
      ? null
      : new Request(target, { method, headers: requestHeaders, body });
  const bytes = prepared ? Buffer.from(await prepared.arrayBuffer()) : null;
  const outgoing: Record<string, string> = Object.fromEntries(
    (prepared?.headers ?? requestHeaders).entries()
  );
  outgoing.host = host;
  if (bytes) outgoing['content-length'] = String(bytes.byteLength);

  return new Promise((resolve, reject) => {
    const request = client.request(
      target,
      {
        method,
        headers: outgoing,
        signal: signal ?? undefined,
        // SNI names the host connected to; Node refuses an IP address there.
        ...(isIP(target.hostname) ? {} : { servername: target.hostname }),
      },
      (response) => {
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(response.headers)) {
          if (Array.isArray(value)) for (const item of value) responseHeaders.append(key, item);
          else if (value !== undefined) responseHeaders.set(key, value);
        }
        const status = response.statusCode ?? 502;
        const nullBody = method === 'HEAD' || status === 204 || status === 304;
        if (nullBody) response.resume();
        resolve(
          new Response(nullBody ? null : (Readable.toWeb(response) as ReadableStream<Uint8Array>), {
            status,
            statusText: response.statusMessage,
            headers: responseHeaders,
          })
        );
      }
    );
    request.on('error', reject);
    if (bytes) request.write(bytes);
    request.end();
  });
}
