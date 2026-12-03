/**
 * Unit Tests: Server Fetch Utilities
 *
 * Tests the server-side fetch utilities for API calls from Server Components.
 *
 * Test Coverage:
 * - getCookieHeader() - Cookie serialization from Next.js cookies
 * - getBaseUrl() - Base URL retrieval from environment
 * - serverFetch() - Fetch with cookie forwarding and cache options
 *
 * @see lib/api/server-fetch.ts
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, afterEach, beforeEach, afterAll, beforeAll, vi } from 'vitest';
import { getCookieHeader, getBaseUrl, getPublicUrl, serverFetch } from '@/lib/api/server-fetch';
import { SELF_CALL_IP_HEADER, verifySelfCallIP } from '@/lib/security/ip';

/**
 * Mock dependencies
 */

// Mock Next.js headers
vi.mock('next/headers', () => ({
  cookies: vi.fn(),
  // The request being rendered: on the install host unless a test says otherwise.
  headers: vi.fn(async () => new Headers({ host: 'localhost:3000' })),
}));

// Mock environment
vi.mock('@/lib/env', () => ({
  env: {
    BETTER_AUTH_URL: 'http://localhost:3000',
    BETTER_AUTH_SECRET: 'test-secret-at-least-32-characters-long',
  },
}));

// host-routing is imported for its pure classifier; nothing here reads the database.
vi.mock('@/lib/db/client', () => ({ prisma: {} }));

// Import mocked modules
import { cookies, headers } from 'next/headers';
import { env } from '@/lib/env';

/**
 * Matches the `Headers` serverFetch sends, by name in any case: it builds a
 * Headers object so a caller's header can never sit beside its own under
 * another spelling.
 */
function headersContaining(expected: Record<string, string>) {
  return {
    asymmetricMatch(actual: unknown): boolean {
      if (!(actual instanceof Headers)) return false;
      return Object.entries(expected).every(([name, value]) => actual.get(name) === value);
    },
    toString: () => 'headersContaining',
    toAsymmetricMatcher: () => `headersContaining(${JSON.stringify(expected)})`,
  };
}

/**
 * Mock cookie store helper
 */
interface MockCookie {
  name: string;
  value: string;
}

function createMockCookieStore(cookieList: MockCookie[]) {
  return {
    getAll: vi.fn(() => cookieList),
  };
}

/**
 * Test Suite: getCookieHeader
 */
describe('getCookieHeader', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should serialize multiple cookies correctly', async () => {
    // Arrange
    const mockCookies = [
      { name: 'session_token', value: 'abc123' },
      { name: 'user_id', value: 'xyz789' },
      { name: 'theme', value: 'dark' },
    ];
    vi.mocked(cookies).mockResolvedValue(createMockCookieStore(mockCookies) as any);

    // Act
    const result = await getCookieHeader();

    // Assert
    expect(result).toBe('session_token=abc123; user_id=xyz789; theme=dark');
  });

  it('should return empty string when no cookies exist', async () => {
    // Arrange
    vi.mocked(cookies).mockResolvedValue(createMockCookieStore([]) as any);

    // Act
    const result = await getCookieHeader();

    // Assert
    expect(result).toBe('');
  });

  it('should handle single cookie', async () => {
    // Arrange
    const mockCookies = [{ name: 'session', value: 'token123' }];
    vi.mocked(cookies).mockResolvedValue(createMockCookieStore(mockCookies) as any);

    // Act
    const result = await getCookieHeader();

    // Assert
    expect(result).toBe('session=token123');
  });

  it('should call cookies() from next/headers', async () => {
    // Arrange
    vi.mocked(cookies).mockResolvedValue(createMockCookieStore([]) as any);

    // Act
    await getCookieHeader();

    // Assert
    expect(cookies).toHaveBeenCalledOnce();
  });

  it('should handle cookies with special characters in values', async () => {
    // Arrange
    const mockCookies = [
      { name: 'token', value: 'abc-123_xyz.456' },
      { name: 'data', value: 'value%20with%20encoding' },
    ];
    vi.mocked(cookies).mockResolvedValue(createMockCookieStore(mockCookies) as any);

    // Act
    const result = await getCookieHeader();

    // Assert
    expect(result).toBe('token=abc-123_xyz.456; data=value%20with%20encoding');
  });
});

/**
 * Test Suite: getBaseUrl
 */
describe('getBaseUrl', () => {
  it('should return the BETTER_AUTH_URL from env', () => {
    // Act
    const result = getBaseUrl();

    // Assert
    expect(result).toBe('http://localhost:3000');
  });

  it('should not include trailing slash', () => {
    // Act
    const result = getBaseUrl();

    // Assert
    expect(result).not.toMatch(/\/$/);
  });

  it('should return the exact value from env.BETTER_AUTH_URL', () => {
    // Act
    const result = getBaseUrl();

    // Assert
    expect(result).toBe(env.BETTER_AUTH_URL);
  });
});

/**
 * Test Suite: getBaseUrl — internal vs public address
 *
 * A server component calling its own API must use an address the *server* can
 * reach. That is not always the public one: behind a local reverse proxy
 * terminating TLS with a certificate Node does not trust, fetching the public
 * URL fails with UNABLE_TO_VERIFY_LEAF_SIGNATURE and every server-rendered page
 * silently loses its data.
 */
describe('getBaseUrl — internal address resolution', () => {
  const mutableEnv = env as { INTERNAL_API_URL?: string };

  afterEach(() => {
    delete mutableEnv.INTERNAL_API_URL;
    vi.unstubAllEnvs();
  });

  it('prefers INTERNAL_API_URL over the public URL', () => {
    mutableEnv.INTERNAL_API_URL = 'http://127.0.0.1:8080';

    expect(getBaseUrl()).toBe('http://127.0.0.1:8080');
  });

  it('lets INTERNAL_API_URL win in development too, over the loopback default', () => {
    mutableEnv.INTERNAL_API_URL = 'http://api.internal:9000';
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('PORT', '3010');

    expect(getBaseUrl()).toBe('http://api.internal:9000');
  });

  it('strips a trailing slash so paths do not double up', () => {
    mutableEnv.INTERNAL_API_URL = 'http://127.0.0.1:8080/';

    expect(getBaseUrl()).toBe('http://127.0.0.1:8080');
  });

  it('ignores an INTERNAL_API_URL of only whitespace', () => {
    mutableEnv.INTERNAL_API_URL = '   ';

    expect(getBaseUrl()).toBe(env.BETTER_AUTH_URL);
  });

  it('calls loopback in development, not the proxied public hostname', () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('PORT', '3010');

    expect(getBaseUrl()).toBe('http://127.0.0.1:3010');
  });

  it('falls back to the public URL in development when the port is unknown', () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('PORT', '');

    expect(getBaseUrl()).toBe(env.BETTER_AUTH_URL);
  });

  it('does not reroute production to loopback — the public URL is reachable there', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PORT', '3000');

    expect(getBaseUrl()).toBe(env.BETTER_AUTH_URL);
  });

  it('ignores a non-numeric PORT rather than addressing a guess', () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('PORT', 'not-a-port');

    expect(getBaseUrl()).toBe(env.BETTER_AUTH_URL);
  });
});

/**
 * Test Suite: getPublicUrl
 *
 * The internal address is loopback in development, so anything another system
 * has to call — a webhook URL pasted into Slack, a link in an email — must come
 * from here instead. Mixing the two produces a URL that works on the developer's
 * machine and nowhere else.
 */
describe('getPublicUrl', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns the public URL, not the internal one', () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('PORT', '3010');

    expect(getPublicUrl()).toBe(env.BETTER_AUTH_URL);
  });

  it('is unaffected by INTERNAL_API_URL, which points inward', () => {
    (env as { INTERNAL_API_URL?: string }).INTERNAL_API_URL = 'http://127.0.0.1:9000';

    try {
      expect(getPublicUrl()).toBe(env.BETTER_AUTH_URL);
    } finally {
      delete (env as { INTERNAL_API_URL?: string }).INTERNAL_API_URL;
    }
  });
});

/**
 * Test Suite: serverFetch
 */
describe('serverFetch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Mock global fetch
    global.fetch = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    );
  });

  it('should call fetch with correct absolute URL (baseUrl + path)', async () => {
    // Arrange
    vi.mocked(cookies).mockResolvedValue(createMockCookieStore([]) as any);
    const mockFetch = vi.mocked(global.fetch);

    // Act
    await serverFetch('/api/v1/users');

    // Assert
    expect(mockFetch).toHaveBeenCalledWith(
      'http://localhost:3000/api/v1/users',
      expect.any(Object)
    );
  });

  it('should forward cookies in the Cookie header', async () => {
    // Arrange
    const mockCookies = [
      { name: 'session_token', value: 'abc123' },
      { name: 'user_id', value: 'xyz789' },
    ];
    vi.mocked(cookies).mockResolvedValue(createMockCookieStore(mockCookies) as any);
    const mockFetch = vi.mocked(global.fetch);

    // Act
    await serverFetch('/api/v1/admin/stats');

    // Assert
    expect(mockFetch).toHaveBeenCalledWith(
      'http://localhost:3000/api/v1/admin/stats',
      expect.objectContaining({
        headers: headersContaining({
          Cookie: 'session_token=abc123; user_id=xyz789',
        }),
      })
    );
  });

  it('should default to cache: no-store', async () => {
    // Arrange
    vi.mocked(cookies).mockResolvedValue(createMockCookieStore([]) as any);
    const mockFetch = vi.mocked(global.fetch);

    // Act
    await serverFetch('/api/v1/users');

    // Assert
    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        cache: 'no-store',
      })
    );
  });

  it('should allow overriding cache option via init', async () => {
    // Arrange
    vi.mocked(cookies).mockResolvedValue(createMockCookieStore([]) as any);
    const mockFetch = vi.mocked(global.fetch);

    // Act
    await serverFetch('/api/v1/users', { cache: 'force-cache' });

    // Assert
    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        cache: 'force-cache',
      })
    );
  });

  it('should merge additional headers from init', async () => {
    // Arrange
    const mockCookies = [{ name: 'session', value: 'token123' }];
    vi.mocked(cookies).mockResolvedValue(createMockCookieStore(mockCookies) as any);
    const mockFetch = vi.mocked(global.fetch);

    // Act
    await serverFetch('/api/v1/users', {
      headers: {
        'Content-Type': 'application/json',
        'X-Custom-Header': 'custom-value',
      },
    });

    // Assert
    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: headersContaining({
          Cookie: 'session=token123',
          'Content-Type': 'application/json',
          'X-Custom-Header': 'custom-value',
        }),
      })
    );
  });

  it('should pass through other init options (method, body, etc.)', async () => {
    // Arrange
    vi.mocked(cookies).mockResolvedValue(createMockCookieStore([]) as any);
    const mockFetch = vi.mocked(global.fetch);
    const requestBody = JSON.stringify({ name: 'John', email: 'john@example.com' });

    // Act
    await serverFetch('/api/v1/users/invite', {
      method: 'POST',
      body: requestBody,
      headers: { 'Content-Type': 'application/json' },
    });

    // Assert
    expect(mockFetch).toHaveBeenCalledWith(
      'http://localhost:3000/api/v1/users/invite',
      expect.objectContaining({
        method: 'POST',
        body: requestBody,
        headers: headersContaining({
          'Content-Type': 'application/json',
        }),
      })
    );
  });

  it('should handle paths with query parameters', async () => {
    // Arrange
    vi.mocked(cookies).mockResolvedValue(createMockCookieStore([]) as any);
    const mockFetch = vi.mocked(global.fetch);

    // Act
    await serverFetch('/api/v1/users?limit=20&sortBy=createdAt');

    // Assert
    expect(mockFetch).toHaveBeenCalledWith(
      'http://localhost:3000/api/v1/users?limit=20&sortBy=createdAt',
      expect.any(Object)
    );
  });

  it('should return the fetch Response', async () => {
    // Arrange
    vi.mocked(cookies).mockResolvedValue(createMockCookieStore([]) as any);
    const mockResponse = new Response(JSON.stringify({ data: 'test' }));
    vi.mocked(global.fetch).mockResolvedValue(mockResponse);

    // Act
    const result = await serverFetch('/api/v1/users');

    // Assert
    expect(result).toBe(mockResponse);
  });

  it('should handle empty cookie header when no cookies exist', async () => {
    // Arrange
    vi.mocked(cookies).mockResolvedValue(createMockCookieStore([]) as any);
    const mockFetch = vi.mocked(global.fetch);

    // Act
    await serverFetch('/api/v1/users');

    // Assert
    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: headersContaining({
          Cookie: '',
        }),
      })
    );
  });

  it('should handle fetch without init parameter', async () => {
    // Arrange
    vi.mocked(cookies).mockResolvedValue(createMockCookieStore([]) as any);
    const mockFetch = vi.mocked(global.fetch);

    // Act
    await serverFetch('/api/v1/users');

    // Assert
    expect(mockFetch).toHaveBeenCalledWith(
      'http://localhost:3000/api/v1/users',
      expect.objectContaining({
        cache: 'no-store',
        headers: headersContaining({
          Cookie: '',
        }),
      })
    );
  });

  it('should preserve cookie header when init.headers is provided', async () => {
    // Arrange
    const mockCookies = [{ name: 'auth', value: 'token' }];
    vi.mocked(cookies).mockResolvedValue(createMockCookieStore(mockCookies) as any);
    const mockFetch = vi.mocked(global.fetch);

    // Act
    await serverFetch('/api/v1/users', {
      headers: { 'X-Custom': 'value' },
    });

    // Assert
    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: headersContaining({
          Cookie: 'auth=token',
          'X-Custom': 'value',
        }),
      })
    );
  });
});

/**
 * Test Suite: serverFetch carries the visitor's IP, signed (#967)
 *
 * The self-call comes from the server, so without this every signed-out
 * visitor is rate-limited in the server's one bucket.
 */
describe('serverFetch visitor IP', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(cookies).mockResolvedValue(createMockCookieStore([]) as any);
    global.fetch = vi.fn(() => Promise.resolve(new Response('{}')));
  });

  afterEach(() => {
    vi.mocked(headers).mockImplementation(async () => new Headers({ host: 'localhost:3000' }));
  });

  function sentHeaders(): Headers {
    const init = vi.mocked(global.fetch).mock.calls[0][1];
    if (!(init?.headers instanceof Headers)) throw new Error('serverFetch sent no Headers');
    return init.headers;
  }

  it('signs the IP of the request being rendered', async () => {
    vi.mocked(headers).mockImplementation(
      async () =>
        new Headers({ host: 'localhost:3000', 'x-forwarded-for': '203.0.113.7, 10.0.0.1' })
    );

    await serverFetch('/api/v1/things');

    const value = sentHeaders().get(SELF_CALL_IP_HEADER) ?? '';
    expect(verifySelfCallIP(value)).toBe('203.0.113.7');
  });

  it('cannot be overridden by the caller’s headers, in any spelling', async () => {
    vi.mocked(headers).mockImplementation(
      async () => new Headers({ host: 'localhost:3000', 'x-real-ip': '198.51.100.4' })
    );

    // A second spelling in a plain object would otherwise be sent beside the
    // signed value, joined to it with ", ", and fail verification.
    await serverFetch('/api/v1/things', { headers: { 'X-Sunrise-Client-IP': 'forged' } });

    expect(verifySelfCallIP(sentHeaders().get(SELF_CALL_IP_HEADER) ?? '')).toBe('198.51.100.4');
  });

  it('keeps headers passed as a Headers object or a tuple list', async () => {
    await serverFetch('/api/v1/things', {
      headers: new Headers({ 'Content-Type': 'application/json' }),
    });
    expect(sentHeaders().get('content-type')).toBe('application/json');

    vi.mocked(global.fetch).mockClear();
    await serverFetch('/api/v1/things', { headers: [['X-Custom', 'value']] });
    expect(sentHeaders().get('x-custom')).toBe('value');
  });

  it('sends the same value for every self-call within one 30-second step', async () => {
    // Next dedupes fetches on their headers: two identical calls in one render
    // must send identical headers, or both reach the API.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_800_000_000_000);
      await serverFetch('/api/v1/things');
      vi.setSystemTime(1_800_000_029_999);
      await serverFetch('/api/v1/things');
    } finally {
      vi.useRealTimers();
    }
    const calls = vi.mocked(global.fetch).mock.calls;
    const values = calls.map(([, init]) =>
      init?.headers instanceof Headers ? init.headers.get(SELF_CALL_IP_HEADER) : null
    );
    expect(values[0]).not.toBeNull();
    expect(values[1]).toBe(values[0]);
  });
});

/**
 * Test Suite: serverFetch on an org subdomain (§140 t-1139)
 *
 * The server works out a request's org from `Host`. A self-call made while
 * rendering a page on `acme.example.com` must carry that `Host`, or the API
 * acts in the session's org. `fetch` cannot send one, so these run against a
 * real local server and read the `Host` it received.
 */
describe('serverFetch on an org subdomain', () => {
  interface Seen {
    host?: string;
    cookie?: string;
    method?: string;
    body: string;
    contentType?: string;
    clientIp?: string;
  }
  let seen: Seen;
  let server: http.Server;
  let base: string;
  const envState = env as unknown as Record<string, string | undefined>;
  const saved = { ...envState };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        seen = {
          host: req.headers.host,
          cookie: req.headers.cookie,
          method: req.method,
          body,
          contentType: req.headers['content-type'],
          clientIp: req.headers[SELF_CALL_IP_HEADER] as string | undefined,
        };
        if (req.url === '/empty') {
          res.writeHead(204).end();
          return;
        }
        res.setHeader('content-type', 'application/json');
        res.setHeader('set-cookie', ['a=1', 'b=2']);
        res.writeHead(req.url === '/missing' ? 404 : 200);
        res.end(JSON.stringify({ success: true, data: { path: req.url } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    vi.clearAllMocks();
    seen = { body: '' };
    envState.BETTER_AUTH_URL = 'https://app.example.com';
    envState.INTERNAL_API_URL = base;
    envState.ORG_SUBDOMAINS_PARENT = 'example.com';
    envState.TENANCY_MODE = 'multi';
    global.fetch = vi.fn(() => Promise.reject(new Error('fetch must not be used on an org host')));
    vi.mocked(cookies).mockResolvedValue(
      createMockCookieStore([
        { name: '__Secure-better-auth.session_token', value: 'tok' },
      ]) as unknown as Awaited<ReturnType<typeof cookies>>
    );
  });

  afterEach(() => {
    for (const key of Object.keys(envState)) delete envState[key];
    Object.assign(envState, saved);
    vi.mocked(headers).mockImplementation(async () => new Headers({ host: 'localhost:3000' }));
  });

  function renderingOn(host: string): void {
    vi.mocked(headers).mockImplementation(async () => new Headers({ host }));
  }

  it('sends the self-call with the org host’s Host and the member’s cookies', async () => {
    renderingOn('acme.example.com');

    const res = await serverFetch('/api/v1/things?x=1');

    expect(seen.host).toBe('acme.example.com');
    expect(seen.cookie).toBe('__Secure-better-auth.session_token=tok');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      success: true,
      data: { path: '/api/v1/things?x=1' },
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('carries the visitor’s signed IP on the org host’s self-call too (#967)', async () => {
    vi.mocked(headers).mockImplementation(
      async () => new Headers({ host: 'acme.example.com', 'x-forwarded-for': '203.0.113.9' })
    );

    await serverFetch('/api/v1/things');

    expect(seen.host).toBe('acme.example.com');
    expect(verifySelfCallIP(seen.clientIp ?? '')).toBe('203.0.113.9');
  });

  it('keeps the port, and drops anything else a Host carried', async () => {
    renderingOn('acme.example.com:3000');
    await serverFetch('/api/v1/things');
    expect(seen.host).toBe('acme.example.com:3000');

    // userinfo in Host normalises to the org's name; copied whole it would name evil.test.
    renderingOn('acme.example.com:1@evil.test');
    await serverFetch('/api/v1/things');
    expect(seen.host).toBe('acme.example.com');
  });

  it('sends a string body with its method and headers', async () => {
    renderingOn('acme.example.com');

    await serverFetch('/api/v1/things', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'é' }),
    });

    expect(seen.method).toBe('POST');
    expect(seen.contentType).toBe('application/json');
    expect(seen.body).toBe('{"name":"é"}');
  });

  it('passes the status and every Set-Cookie back', async () => {
    renderingOn('acme.example.com');

    const res = await serverFetch('/missing');

    expect(res.status).toBe(404);
    expect(res.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
  });

  it('answers a 204 with no body', async () => {
    renderingOn('acme.example.com');

    const res = await serverFetch('/empty');

    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
  });

  it('sends any body fetch takes, encoded as fetch would', async () => {
    renderingOn('acme.example.com');

    await serverFetch('/api/v1/things', { method: 'POST', body: new URLSearchParams({ a: '1' }) });

    expect(seen.body).toBe('a=1');
    expect(seen.contentType).toBe('application/x-www-form-urlencoded;charset=UTF-8');
  });

  it('through the public URL, calls the org host’s own address with fetch, so TLS names it', async () => {
    envState.INTERNAL_API_URL = undefined;
    global.fetch = vi.fn(() => Promise.resolve(new Response('{}')));
    renderingOn('acme.example.com');

    await serverFetch('/api/v1/things');

    expect(global.fetch).toHaveBeenCalledWith(
      'https://acme.example.com/api/v1/things',
      expect.objectContaining({
        headers: headersContaining({ Cookie: '__Secure-better-auth.session_token=tok' }),
        cache: 'no-store',
      })
    );
  });

  it('keeps a path the install is served under', async () => {
    envState.INTERNAL_API_URL = undefined;
    envState.BETTER_AUTH_URL = 'https://app.example.com/portal';
    global.fetch = vi.fn(() => Promise.resolve(new Response('{}')));
    renderingOn('acme.example.com');

    await serverFetch('/api/v1/things');

    expect(global.fetch).toHaveBeenCalledWith(
      'https://acme.example.com/portal/api/v1/things',
      expect.any(Object)
    );
  });

  it('uses fetch as before on the install host', async () => {
    global.fetch = vi.fn(() => Promise.resolve(new Response('{}')));
    renderingOn('app.example.com');

    await serverFetch('/api/v1/things');

    expect(global.fetch).toHaveBeenCalledWith(`${base}/api/v1/things`, expect.any(Object));
  });

  it('with nothing configured, uses fetch as before on any host', async () => {
    envState.ORG_SUBDOMAINS_PARENT = undefined;
    global.fetch = vi.fn(() => Promise.resolve(new Response('{}')));
    renderingOn('acme.example.com');

    await serverFetch('/api/v1/things');

    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});
