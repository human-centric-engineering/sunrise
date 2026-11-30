/**
 * Unit Test: the proxy's part in signing in once (§140 t-1139)
 *
 * With the session cookie on the parent domain, every org host is the same
 * site, so `SameSite=Lax` no longer separates one org's host from another's.
 * The proxy's Origin check is what stops a page on one org host posting to
 * another, so it is tested here on org hosts. The proxy also deletes the
 * host-only copy of the session cookie, left from before the switch, on
 * every request that reaches the app. With nothing configured, it sets no
 * cookie it did not set before.
 *
 * @see proxy.ts · lib/auth/org-subdomain-session.ts
 * @see .context/tenancy/domains.md — "Sign in once"
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/logging/context', () => ({
  generateRequestId: vi.fn(() => 'rid-1'),
}));
vi.mock('@/lib/security/headers', () => ({ setSecurityHeaders: vi.fn() }));
vi.mock('@/lib/security/rate-limit-middleware', () => ({
  applyRateLimit: vi.fn(async () => null),
}));
vi.mock('@/lib/app/frame-ancestors', () => ({
  resolveAppFrameAncestors: vi.fn(async () => []),
}));

const db = vi.hoisted(() => ({ findUnique: vi.fn() }));

// The session read the proxy makes before sending a signed-in visitor back to
// an org host. Signed in unless a test says the session no longer reads back.
const session = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock('@/lib/auth/config', () => ({ auth: { api: { getSession: session.getSession } } }));
vi.mock('@/lib/db/client', () => ({ prisma: { orgSubdomain: { findUnique: db.findUnique } } }));

import { proxy } from '@/proxy';
import { env } from '@/lib/env';
import { __resetHostRoutingForTests } from '@/lib/tenancy/host-routing';

const SESSION = '__Secure-better-auth.session_token=tok; __Secure-better-auth.session_data=cache';

function on(
  host: string,
  path: string,
  init: { headers?: Record<string, string>; method?: string } = {}
): NextRequest {
  return new NextRequest(`https://${host}${path}`, {
    method: init.method ?? 'GET',
    headers: { host, ...(init.headers ?? {}) },
  });
}

/** The session-cookie deletions on a response (the visitor cookie is not one). */
function sessionClears(response: Response): string[] {
  return response.headers.getSetCookie().filter((cookie) => cookie.includes('better-auth.'));
}

const saved = {
  parent: env.ORG_SUBDOMAINS_PARENT,
  mode: env.TENANCY_MODE,
  authUrl: env.BETTER_AUTH_URL,
};

beforeEach(() => {
  vi.clearAllMocks();
  __resetHostRoutingForTests();
  env.ORG_SUBDOMAINS_PARENT = 'example.com';
  env.TENANCY_MODE = 'multi';
  env.BETTER_AUTH_URL = 'https://app.example.com';
  session.getSession.mockResolvedValue({ user: { id: 'user-1' }, session: { id: 'session-1' } });
  db.findUnique.mockImplementation(({ where }: { where: { name: string } }) => {
    const orgs: Record<string, string> = { acme: 'org-acme', globex: 'org-globex' };
    const orgId = orgs[where.name];
    return Promise.resolve(orgId ? { status: 'LIVE', org: { id: orgId, status: 'ACTIVE' } } : null);
  });
});

afterEach(() => {
  env.ORG_SUBDOMAINS_PARENT = saved.parent;
  env.TENANCY_MODE = saved.mode;
  env.BETTER_AUTH_URL = saved.authUrl;
});

describe('a state-changing request between org hosts', () => {
  it('refuses a POST from one org’s host to another’s', async () => {
    const response = await proxy(
      on('globex.example.com', '/api/v1/users/me', {
        method: 'POST',
        headers: { origin: 'https://acme.example.com', cookie: SESSION },
      })
    );
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      success: false,
      error: { code: 'FORBIDDEN' },
    });
  });

  it.each(['PUT', 'PATCH', 'DELETE'])('refuses a %s between org hosts too', async (method) => {
    const response = await proxy(
      on('globex.example.com', '/api/v1/users/me', {
        method,
        headers: { origin: 'https://acme.example.com', cookie: SESSION },
      })
    );
    expect(response.status).toBe(403);
  });

  it('refuses a sign-out posted from another org’s host', async () => {
    const response = await proxy(
      on('globex.example.com', '/api/auth/sign-out', {
        method: 'POST',
        headers: { origin: 'https://acme.example.com', cookie: SESSION },
      })
    );
    expect(response.status).toBe(403);
  });

  it('serves a POST from the org host’s own pages', async () => {
    const response = await proxy(
      on('acme.example.com', '/api/v1/users/me', {
        method: 'POST',
        headers: { origin: 'https://acme.example.com', cookie: SESSION },
      })
    );
    expect(response.status).toBe(200);
  });
});

describe('the host-only copy of the session cookie', () => {
  it('is deleted on the install host, without touching the parent’s copy', async () => {
    const response = await proxy(
      on('app.example.com', '/dashboard', { headers: { cookie: SESSION } })
    );

    const clears = sessionClears(response);
    expect(clears).toHaveLength(2);
    expect(clears).toContain(
      '__Secure-better-auth.session_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure'
    );
    expect(clears).toContain(
      '__Secure-better-auth.session_data=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure'
    );
    for (const clear of clears) expect(clear).not.toMatch(/domain=/i);
  });

  it('is deleted on a session read and on sign-out', async () => {
    const read = await proxy(
      on('app.example.com', '/api/auth/get-session', { headers: { cookie: SESSION } })
    );
    const signOut = await proxy(
      on('acme.example.com', '/api/auth/sign-out', {
        method: 'POST',
        headers: { origin: 'https://acme.example.com', cookie: SESSION },
      })
    );
    expect(sessionClears(read)).toHaveLength(2);
    expect(sessionClears(signOut)).toHaveLength(2);
  });

  it('is deleted alongside a freshly minted visitor cookie, not instead of it', async () => {
    const response = await proxy(on('app.example.com', '/', { headers: { cookie: SESSION } }));
    const cookies = response.headers.getSetCookie();
    expect(cookies.some((cookie) => cookie.startsWith('sunrise_vid='))).toBe(true);
    expect(sessionClears(response)).toHaveLength(2);
  });

  it('leaves a request with no session cookie alone', async () => {
    const response = await proxy(on('app.example.com', '/', { headers: { cookie: 'theme=dark' } }));
    expect(sessionClears(response)).toEqual([]);
  });
});

describe('a signed-in member sent to the install host’s login from an org host', () => {
  function loginWith(callbackUrl: string): NextRequest {
    return on('app.example.com', `/login?callbackUrl=${encodeURIComponent(callbackUrl)}`, {
      headers: { cookie: SESSION },
    });
  }

  it('goes back to the live org host it came from', async () => {
    const response = await proxy(loginWith('https://acme.example.com/accept-invite?token=t'));
    expect(response.status).toBe(307);
    // Read without refreshing: a refreshed cookie could not reach the browser here.
    expect(session.getSession).toHaveBeenCalledWith(
      expect.objectContaining({ query: { disableRefresh: true } })
    );
    expect(response.headers.get('location')).toBe('https://acme.example.com/accept-invite?token=t');
  });

  it('deletes a host-only copy on the way, so a pre-switch session cannot bounce between hosts', async () => {
    const response = await proxy(loginWith('https://acme.example.com/'));
    expect(sessionClears(response)).toHaveLength(2);
  });

  it('goes to the landing route when the cookie names no live session, so a stale one cannot loop', async () => {
    session.getSession.mockResolvedValueOnce(null);
    const response = await proxy(loginWith('https://acme.example.com/'));
    expect(response.headers.get('location')).toBe('https://app.example.com/dashboard');
  });

  it('goes to the landing route when the session cannot be read', async () => {
    session.getSession.mockRejectedValueOnce(new Error('db down'));
    const response = await proxy(loginWith('https://acme.example.com/'));
    expect(response.headers.get('location')).toBe('https://app.example.com/dashboard');
  });

  it.each([
    ['a name no org holds', 'https://nobody.example.com/'],
    ['a host outside the parent', 'https://evil.test/'],
    ['a root-relative path, as before', '/settings'],
  ])('goes to the landing route for %s', async (_label, callbackUrl) => {
    const response = await proxy(loginWith(callbackUrl));
    expect(new URL(response.headers.get('location') ?? '').href).toBe(
      'https://app.example.com/dashboard'
    );
  });
});

describe('with nothing configured', () => {
  beforeEach(() => {
    env.ORG_SUBDOMAINS_PARENT = undefined;
  });

  it('deletes no session cookie', async () => {
    const response = await proxy(
      on('app.example.com', '/dashboard', { headers: { cookie: SESSION } })
    );
    expect(sessionClears(response)).toEqual([]);
  });

  it('at single with a parent set, deletes none either', async () => {
    env.ORG_SUBDOMAINS_PARENT = 'example.com';
    env.TENANCY_MODE = 'single';
    const response = await proxy(
      on('app.example.com', '/dashboard', { headers: { cookie: SESSION } })
    );
    expect(sessionClears(response)).toEqual([]);
  });

  it('sends a signed-in visitor on /login to the landing route, whatever the callbackUrl', async () => {
    const response = await proxy(
      on(
        'app.example.com',
        `/login?callbackUrl=${encodeURIComponent('https://acme.example.com/')}`,
        {
          headers: { cookie: SESSION },
        }
      )
    );
    expect(response.headers.get('location')).toBe('https://app.example.com/dashboard');
    expect(db.findUnique).not.toHaveBeenCalled();
  });

  it('still refuses a POST whose Origin is another host', async () => {
    const response = await proxy(
      on('app.example.com', '/api/v1/users/me', {
        method: 'POST',
        headers: { origin: 'https://evil.test', cookie: SESSION },
      })
    );
    expect(response.status).toBe(403);
  });
});
