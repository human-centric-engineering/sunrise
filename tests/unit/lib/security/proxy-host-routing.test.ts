/**
 * Unit Test: the proxy's host routing (§140 t-1138)
 *
 * The wiring in `proxy.ts`, against the real host lookup with the database
 * mocked: a live subdomain sets the org (a forged header is overwritten and
 * the fork's resolver is not asked), an unknown name is the app's 404, a
 * failed lookup is a 503 that never falls back, and the admin and sign-in
 * never serve on an org host. With nothing configured the same requests are
 * handled exactly as before, and nothing is read.
 *
 * The rules themselves have their own tests: tests/unit/lib/tenancy/
 * host-routing.test.ts and host-proxy.test.ts.
 *
 * @see proxy.ts · lib/tenancy/host-routing.ts · lib/tenancy/host-proxy.ts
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
vi.mock('@/lib/app/frameable-paths.json', () => ({ default: ['/embed/'] }));

const db = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock('@/lib/db/client', () => ({ prisma: { orgSubdomain: { findUnique: db.findUnique } } }));

import { proxy, config } from '@/proxy';
import { env } from '@/lib/env';
import { logger } from '@/lib/logging';
import { applyRateLimit } from '@/lib/security/rate-limit-middleware';
import { resolveAppFrameAncestors } from '@/lib/app/frame-ancestors';
import { __resetTenantResolverForTests, registerTenantResolver } from '@/lib/tenancy/resolver';
import { __resetHostRoutingForTests } from '@/lib/tenancy/host-routing';
import { HOST_NOT_FOUND_PATH } from '@/lib/tenancy/host-proxy';

const SESSION = 'better-auth.session_token=valid-session-token';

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

/** What the proxy forwarded to the app as a request header. */
function forwarded(response: Response, name: string): string | null {
  return response.headers.get(`x-middleware-request-${name}`);
}

const saved = {
  parent: env.ORG_SUBDOMAINS_PARENT,
  mode: env.TENANCY_MODE,
  authUrl: env.BETTER_AUTH_URL,
};

const resolver = vi.fn((_request: Request): string | null => 'org-from-resolver');

beforeEach(() => {
  vi.clearAllMocks();
  __resetHostRoutingForTests();
  __resetTenantResolverForTests();
  registerTenantResolver(resolver);
  env.ORG_SUBDOMAINS_PARENT = 'example.com';
  env.TENANCY_MODE = 'multi';
  env.BETTER_AUTH_URL = 'https://app.example.com';
  db.findUnique.mockImplementation(({ where }: { where: { name: string } }) =>
    Promise.resolve(
      where.name === 'acme' ? { status: 'LIVE', org: { id: 'org-acme', status: 'ACTIVE' } } : null
    )
  );
});

afterEach(() => {
  env.ORG_SUBDOMAINS_PARENT = saved.parent;
  env.TENANCY_MODE = saved.mode;
  env.BETTER_AUTH_URL = saved.authUrl;
  __resetTenantResolverForTests();
});

describe('a live org subdomain', () => {
  it('is served as that org, overwriting a forged x-sunrise-org', async () => {
    const response = await proxy(
      on('acme.example.com', '/', { headers: { 'x-sunrise-org': 'org-victim' } })
    );
    expect(response.status).toBe(200);
    expect(forwarded(response, 'x-sunrise-org')).toBe('org-acme');
    expect(forwarded(response, 'x-sunrise-host-kind')).toBe('subdomain');
  });

  it('does not ask the fork’s resolver: the host’s answer is final', async () => {
    await proxy(on('acme.example.com', '/'));
    expect(resolver).not.toHaveBeenCalled();
  });

  it('keys the rate limit on the host’s org', async () => {
    const request = on('acme.example.com', '/api/v1/users/me');
    await proxy(request);
    expect(applyRateLimit).toHaveBeenCalledWith(request, 'org-acme');
  });

  it('hands the fork’s frame-ancestors resolver the resolved org', async () => {
    const request = on('acme.example.com', '/embed/form-1');
    await proxy(request);
    expect(resolveAppFrameAncestors).toHaveBeenCalledWith(request, {
      orgId: 'org-acme',
      hostKind: 'subdomain',
    });
  });

  it('sends a signed-out visitor to the install host’s login, returning here', async () => {
    const response = await proxy(on('acme.example.com', '/dashboard?tab=2'));
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.origin).toBe('https://app.example.com');
    expect(location.pathname).toBe('/login');
    expect(location.searchParams.get('callbackUrl')).toBe(
      'https://acme.example.com/dashboard?tab=2'
    );
  });

  it('serves a signed-in visitor’s protected page here', async () => {
    const response = await proxy(
      on('acme.example.com', '/dashboard', { headers: { cookie: SESSION } })
    );
    expect(response.status).toBe(200);
    expect(forwarded(response, 'x-sunrise-org')).toBe('org-acme');
  });
});

describe('the admin and sign-in on an org host', () => {
  it.each(['/admin', '/admin/orgs/org-1'])(
    'never serves %s: a 308 to the install host',
    async (path) => {
      const response = await proxy(on('acme.example.com', path, { headers: { cookie: SESSION } }));
      expect(response.status).toBe(308);
      expect(response.headers.get('location')).toBe(`https://app.example.com${path}`);
    }
  );

  it('answers the admin API with a 404', async () => {
    const response = await proxy(
      on('acme.example.com', '/api/v1/admin/orgs', { headers: { cookie: SESSION } })
    );
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'NOT_FOUND' } });
  });

  it('answers sign-in with a 404', async () => {
    const response = await proxy(
      on('acme.example.com', '/api/auth/sign-in/email', { method: 'POST' })
    );
    expect(response.status).toBe(404);
  });

  it('sends the login page to the install host with a 308', async () => {
    const response = await proxy(on('acme.example.com', '/login'));
    expect(response.status).toBe(308);
    expect(new URL(response.headers.get('location') ?? '').origin).toBe('https://app.example.com');
  });
});

describe('a host that names no org', () => {
  it('renders the app’s not-found page for a name no org holds', async () => {
    const response = await proxy(on('gone.example.com', '/', { headers: { cookie: SESSION } }));
    expect(response.headers.get('x-middleware-rewrite')).toBe(
      `https://gone.example.com${HOST_NOT_FOUND_PATH}`
    );
    // Nothing a client sent about its org reaches the page.
    expect(forwarded(response, 'x-sunrise-org')).toBeNull();
    expect(resolver).not.toHaveBeenCalled();
  });

  it('answers an API path with a 404 in the JSON envelope', async () => {
    const response = await proxy(
      on('gone.example.com', '/api/v1/users/me', {
        headers: { cookie: SESSION, 'x-sunrise-org': 'org-acme' },
      })
    );
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'NOT_FOUND' } });
  });

  it('is a 404 for a host two labels deep', async () => {
    const response = await proxy(on('a.acme.example.com', '/api/v1/users/me'));
    expect(response.status).toBe(404);
    expect(db.findUnique).not.toHaveBeenCalled();
  });
});

describe('a lookup that cannot be made', () => {
  it('is a 503 with Retry-After, logged, never the session’s org', async () => {
    db.findUnique.mockRejectedValue(new Error('connection refused'));
    const logged = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const response = await proxy(
      on('acme.example.com', '/dashboard', {
        headers: { cookie: SESSION, 'x-sunrise-org': 'org-acme' },
      })
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    expect(forwarded(response, 'x-sunrise-org')).toBeNull();
    expect(applyRateLimit).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith(
      'Host lookup failed; answering 503',
      expect.anything(),
      expect.objectContaining({ host: 'acme.example.com', reason: 'connection refused' })
    );
  });
});

describe('with nothing configured', () => {
  beforeEach(() => {
    env.ORG_SUBDOMAINS_PARENT = undefined;
  });

  it.each([
    ['acme.example.com', '/dashboard'],
    ['gone.example.com', '/'],
    ['a.b.example.com', '/api/v1/users/me'],
    ['app.example.com', '/admin/orgs'],
  ])('handles %s%s as before: the resolver names the org, nothing is read', async (host, path) => {
    const response = await proxy(on(host, path, { headers: { cookie: SESSION } }));
    expect(response.status).toBe(200);
    expect(forwarded(response, 'x-sunrise-org')).toBe('org-from-resolver');
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(db.findUnique).not.toHaveBeenCalled();
  });

  it('at single with a parent set, routes nothing either', async () => {
    env.ORG_SUBDOMAINS_PARENT = 'example.com';
    env.TENANCY_MODE = 'single';
    const response = await proxy(
      on('acme.example.com', '/admin', { headers: { cookie: SESSION } })
    );
    expect(response.status).toBe(200);
    expect(db.findUnique).not.toHaveBeenCalled();
  });
});

describe('the install host', () => {
  it('asks the fork’s resolver and marks the host kind', async () => {
    const response = await proxy(
      on('app.example.com', '/dashboard', { headers: { cookie: SESSION } })
    );
    expect(forwarded(response, 'x-sunrise-org')).toBe('org-from-resolver');
    expect(forwarded(response, 'x-sunrise-host-kind')).toBe('install');
    expect(db.findUnique).not.toHaveBeenCalled();
  });

  it('strips a client’s x-sunrise-host-kind', async () => {
    const response = await proxy(
      on('www.example.com', '/', { headers: { 'x-sunrise-host-kind': 'subdomain' } })
    );
    expect(forwarded(response, 'x-sunrise-host-kind')).toBe('other');
  });
});

describe('the matcher', () => {
  it('runs on every API path, image-like or not', () => {
    expect(config.matcher).toContain('/api/:path*');
  });
});
