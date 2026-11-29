/**
 * Tests: lib/tenancy/host-proxy.ts — what an org host answers before anything
 * renders (§140 t-1138, "Admin only on the install host")
 *
 * An admin URL on an org host never serves the admin: pages go to the install
 * host with a 308, the admin and sign-in APIs are a 404, and a sign-in started
 * here returns here. Each row of the spec's table is a test.
 */
import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/env', () => ({
  env: { BETTER_AUTH_URL: 'https://app.example.com', TENANCY_MODE: 'multi' },
}));
vi.mock('@/lib/app/subdomains', () => ({ appReservedSubdomains: [], initAppSubdomains: () => {} }));

import {
  HOST_RETRY_AFTER_SECONDS,
  hostNotFoundApiResponse,
  hostUnavailableResponse,
  isApiPath,
  orgHostInstallOnly,
  orgHostLoginUrl,
  orgHostOrigin,
} from '@/lib/tenancy/host-proxy';

function onOrgHost(path: string, host = 'acme.example.com'): NextRequest {
  return new NextRequest(`https://${host}${path}`, { headers: { host } });
}

describe('orgHostInstallOnly', () => {
  it.each(['/admin', '/admin/domains', '/admin/orgs/org-1?tab=members'])(
    'sends %s to the same path and query on the install host with a 308',
    (path) => {
      const response = orgHostInstallOnly(onOrgHost(path), 'rid');
      expect(response?.status).toBe(308);
      expect(response?.headers.get('location')).toBe(`https://app.example.com${path}`);
      expect(response?.headers.get('x-request-id')).toBe('rid');
    }
  );

  it.each(['/login', '/signup', '/reset-password', '/verify-email', '/accept-invite'])(
    'sends the sign-in page %s to the install host, returning to this host',
    (path) => {
      const response = orgHostInstallOnly(onOrgHost(path), 'rid');
      expect(response?.status).toBe(308);
      const location = new URL(response?.headers.get('location') ?? '');
      expect(location.origin).toBe('https://app.example.com');
      expect(location.pathname).toBe(path);
      expect(location.searchParams.get('callbackUrl')).toBe('https://acme.example.com/');
    }
  );

  it.each(['/login', '/admin/orgs'])(
    'answers a POST to %s with a 303, so the browser does not send the form body on',
    (path) => {
      const request = new NextRequest(`https://acme.example.com${path}`, {
        method: 'POST',
        headers: { host: 'acme.example.com' },
        body: 'email=a%40b.test&password=secret',
      });
      const response = orgHostInstallOnly(request, 'rid');
      expect(response?.status).toBe(303);
      expect(new URL(response?.headers.get('location') ?? '').origin).toBe(
        'https://app.example.com'
      );
    }
  );

  it('keeps the page’s own callbackUrl, on this host, and every other parameter', () => {
    const response = orgHostInstallOnly(
      onOrgHost('/reset-password?token=abc&callbackUrl=%2Fdashboard%3Ftab%3D1'),
      'rid'
    );
    const location = new URL(response?.headers.get('location') ?? '');
    expect(location.searchParams.get('token')).toBe('abc');
    expect(location.searchParams.get('callbackUrl')).toBe(
      'https://acme.example.com/dashboard?tab=1'
    );
  });

  it.each(['https://evil.test/', '//evil.test/x', '/\\evil.test'])(
    'never returns a sign-in to another host (callbackUrl %s)',
    (callbackUrl) => {
      const response = orgHostInstallOnly(
        onOrgHost(`/login?callbackUrl=${encodeURIComponent(callbackUrl)}`),
        'rid'
      );
      const location = new URL(response?.headers.get('location') ?? '');
      expect(location.searchParams.get('callbackUrl')).toBe('https://acme.example.com/');
    }
  );

  it.each([
    '/api/v1/admin/orgs',
    '/api/v1/admin',
    '/api/v1/admin/subdomains/x.png',
    '/api/auth/sign-in/email',
    '/api/auth/sign-up/email',
    '/api/auth/callback/google',
    '/api/auth/sign-in/social',
    '/api/auth/request-password-reset',
    '/api/auth/send-verification-email',
    '/api/auth/accept-invite',
  ])('answers %s with a 404 in the JSON envelope', async (path) => {
    const response = orgHostInstallOnly(onOrgHost(path), 'rid');
    expect(response?.status).toBe(404);
    await expect(response?.json()).resolves.toEqual({
      success: false,
      error: { code: 'NOT_FOUND', message: 'Not found' },
    });
  });

  it.each([
    '/api/auth/get-session',
    '/api/auth/sign-out',
    '/api/v1/users/me',
    '/dashboard',
    '/',
    '/administrator',
    '/login-help',
    '/api/v1/administer',
  ])('serves %s here', (path) => {
    expect(orgHostInstallOnly(onOrgHost(path), 'rid')).toBeNull();
  });
});

describe('orgHostOrigin', () => {
  it('keeps a numeric port', () => {
    expect(orgHostOrigin(onOrgHost('/', 'acme.example.com:8443'))).toBe(
      'https://acme.example.com:8443'
    );
  });

  it('rebuilds the host rather than copying it, so userinfo cannot redirect elsewhere', () => {
    const request = new NextRequest('https://acme.example.com/login', {
      headers: { host: 'acme.example.com:1@evil.test' },
    });
    expect(orgHostOrigin(request)).toBe('https://acme.example.com');
  });
});

describe('orgHostLoginUrl', () => {
  it('is the install host’s login, returning to the page asked for on this host', () => {
    const url = orgHostLoginUrl(onOrgHost('/dashboard/reports?range=7d'));
    expect(url.origin).toBe('https://app.example.com');
    expect(url.pathname).toBe('/login');
    expect(url.searchParams.get('callbackUrl')).toBe(
      'https://acme.example.com/dashboard/reports?range=7d'
    );
  });
});

describe('the 404 and 503 answers', () => {
  it('answers a 404 in the JSON envelope for an API path', async () => {
    const response = hostNotFoundApiResponse('rid');
    expect(response.status).toBe(404);
    expect(response.headers.get('x-request-id')).toBe('rid');
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'NOT_FOUND' } });
  });

  it('answers a 503 with Retry-After, JSON on an API path', async () => {
    const response = hostUnavailableResponse('/api/v1/users/me', 'rid');
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe(String(HOST_RETRY_AFTER_SECONDS));
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'HOST_UNAVAILABLE' } });
  });

  it('answers a 503 with Retry-After, as text on a page', async () => {
    const response = hostUnavailableResponse('/dashboard', 'rid');
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    expect(response.headers.get('content-type')).toContain('text/plain');
    await expect(response.text()).resolves.toContain('could not be checked');
  });

  it('isApiPath matches whole segments', () => {
    expect(isApiPath('/api')).toBe(true);
    expect(isApiPath('/api/v1/x')).toBe(true);
    expect(isApiPath('/apiary')).toBe(false);
  });
});
