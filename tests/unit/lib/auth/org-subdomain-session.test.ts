/**
 * Tests: one session across the install host and the org subdomains (§140
 * t-1139).
 *
 * The rules in `lib/auth/org-subdomain-session.ts`, then the real better-auth
 * options in `lib/auth/config.ts` built from them: with org subdomains on, the
 * session cookie better-auth sets carries `Domain=<parent>` and the org hosts
 * are trusted origins; with nothing configured, neither changes.
 *
 * @see lib/auth/org-subdomain-session.ts
 * @see .context/tenancy/domains.md — "Sign in once"
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HostRoutingConfig } from '@/lib/tenancy/host-routing';

interface EnvState {
  NODE_ENV: string;
  BETTER_AUTH_URL: string;
  BETTER_AUTH_SECRET: string;
  DATABASE_URL: string;
  NEXT_PUBLIC_APP_URL: string;
  EMAIL_FROM: string;
  SIGNUP_MODE: string;
  TENANCY_MODE: 'single' | 'multi';
  ORG_SUBDOMAINS_PARENT?: string;
}
const envState = vi.hoisted((): EnvState => ({
  NODE_ENV: 'test',
  BETTER_AUTH_URL: 'https://app.example.com',
  BETTER_AUTH_SECRET: 'x'.repeat(32),
  DATABASE_URL: 'postgresql://test:test@localhost:5432/test',
  NEXT_PUBLIC_APP_URL: 'https://app.example.com',
  EMAIL_FROM: 'test@example.com',
  SIGNUP_MODE: 'open',
  TENANCY_MODE: 'single',
}));
vi.mock('@/lib/env', () => ({
  env: envState,
  isProduction: () => false,
  isDevelopment: () => false,
  isTest: () => true,
}));
vi.mock('@/lib/db/client', () => ({ prisma: {} }));
vi.mock('@/lib/email/send', () => ({ sendEmail: vi.fn() }));
vi.mock('@/lib/email/client', () => ({ validateEmailConfig: vi.fn() }));

import {
  hostOnlySessionCookieClears,
  orgSubdomainAuthOptions,
  parentSessionCookieClears,
} from '@/lib/auth/org-subdomain-session';

const ON: HostRoutingConfig = { parent: 'example.com', installHost: 'app.example.com' };
const OFF: HostRoutingConfig = { parent: null, installHost: 'app.example.com' };

afterEach(() => {
  envState.TENANCY_MODE = 'single';
  delete envState.ORG_SUBDOMAINS_PARENT;
  envState.BETTER_AUTH_URL = 'https://app.example.com';
});

describe('orgSubdomainAuthOptions', () => {
  it('sets the cookie on the parent and trusts every host under it', () => {
    expect(orgSubdomainAuthOptions(ON, 'https://app.example.com')).toEqual({
      crossSubDomainCookies: { enabled: true, domain: 'example.com' },
      trustedOrigins: ['https://*.example.com'],
    });
  });

  it('keeps the install’s scheme and port in the trusted origin', () => {
    const local: HostRoutingConfig = {
      parent: 'sunrise.localhost',
      installHost: 'app.sunrise.localhost',
    };
    expect(
      orgSubdomainAuthOptions(local, 'http://app.sunrise.localhost:3000').trustedOrigins
    ).toEqual(['http://*.sunrise.localhost:3000']);
  });

  it('changes nothing when org subdomains are off', () => {
    expect(orgSubdomainAuthOptions(OFF, 'https://app.example.com')).toEqual({});
  });
});

describe('hostOnlySessionCookieClears', () => {
  it('deletes the host-only copy of each better-auth cookie, with no Domain', () => {
    const clears = hostOnlySessionCookieClears([
      'better-auth.session_token',
      '__Secure-better-auth.session_data',
      'theme',
      'sunrise_vid',
    ]);

    expect(clears).toEqual([
      'better-auth.session_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax',
      '__Secure-better-auth.session_data=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure',
    ]);
    // A Domain would reach the parent's copy: the session itself.
    for (const clear of clears) expect(clear).not.toMatch(/domain=/i);
  });

  it('clears a name once however often the request carried it', () => {
    // Both copies arrive under one name; one deletion of the host-only copy.
    expect(
      hostOnlySessionCookieClears(['better-auth.session_token', 'better-auth.session_token'])
    ).toHaveLength(1);
  });

  it('clears nothing for a request that carries no better-auth cookie', () => {
    expect(hostOnlySessionCookieClears(['theme', 'better-authx.session_token'])).toEqual([]);
  });
});

describe('parentSessionCookieClears', () => {
  it('deletes the parent-domain copy of the session cookies, both prefixes', () => {
    const clears = parentSessionCookieClears(null, ON);
    expect(clears).toContain(
      'better-auth.session_token=; Domain=example.com; Path=/; Max-Age=0; HttpOnly; SameSite=Lax'
    );
    expect(clears).toContain(
      '__Secure-better-auth.session_token=; Domain=example.com; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure'
    );
    expect(clears).toContain(
      '__Secure-better-auth.session_data=; Domain=example.com; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure'
    );
  });

  it('also deletes every better-auth cookie the request carries, a chunked cache included', () => {
    const clears = parentSessionCookieClears(
      '__Secure-better-auth.session_data.0=a; __Secure-better-auth.session_data.1=b; theme=dark',
      ON
    );
    expect(clears).toContain(
      '__Secure-better-auth.session_data.0=; Domain=example.com; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure'
    );
    expect(clears).toContain(
      '__Secure-better-auth.session_data.1=; Domain=example.com; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure'
    );
    expect(clears.some((c) => c.startsWith('theme='))).toBe(false);
  });

  it('is empty when org subdomains are off', () => {
    expect(parentSessionCookieClears('better-auth.session_token=x', OFF)).toEqual([]);
  });
});

describe('the better-auth options in lib/auth/config.ts', () => {
  async function loadAuth() {
    vi.resetModules();
    return (await import('@/lib/auth/config')).auth;
  }

  it('with nothing configured, sets a host-only cookie and trusts only the install', async () => {
    const auth = await loadAuth();
    expect(auth.options.advanced?.crossSubDomainCookies).toBeUndefined();
    expect(auth.options.trustedOrigins).toBeUndefined();

    const context = await auth.$context;
    expect(context.authCookies.sessionToken.attributes.domain).toBeUndefined();
  });

  it('at single with a parent set, changes nothing either', async () => {
    envState.ORG_SUBDOMAINS_PARENT = 'example.com';
    const auth = await loadAuth();
    expect(auth.options.advanced?.crossSubDomainCookies).toBeUndefined();
    expect(auth.options.trustedOrigins).toBeUndefined();
  });

  it('with org subdomains on, sets the session cookie on the parent', async () => {
    envState.ORG_SUBDOMAINS_PARENT = 'example.com';
    envState.TENANCY_MODE = 'multi';
    const auth = await loadAuth();

    const context = await auth.$context;
    const { sessionToken, sessionData } = context.authCookies;
    expect(sessionToken.name).toBe('__Secure-better-auth.session_token');
    expect(sessionToken.attributes).toMatchObject({
      domain: 'example.com',
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
    });
    // The cookie cache is a copy of the session: it must travel with it.
    expect(sessionData.attributes.domain).toBe('example.com');
  });

  it('with org subdomains on, trusts an org host and nothing outside the parent', async () => {
    envState.ORG_SUBDOMAINS_PARENT = 'example.com';
    envState.TENANCY_MODE = 'multi';
    const auth = await loadAuth();

    const context = await auth.$context;
    expect(context.isTrustedOrigin('https://acme.example.com')).toBe(true);
    expect(context.isTrustedOrigin('https://app.example.com')).toBe(true);
    expect(context.isTrustedOrigin('https://example.com.evil.test')).toBe(false);
    expect(context.isTrustedOrigin('https://evilexample.com')).toBe(false);
    expect(context.isTrustedOrigin('http://acme.example.com')).toBe(false);
  });
});
