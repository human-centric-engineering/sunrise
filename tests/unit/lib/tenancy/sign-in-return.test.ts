/**
 * Tests: where a sign-in may return to (§140 t-1139).
 *
 * `signInReturnOrigins()` decides the origins the sign-in form may follow an
 * absolute `callbackUrl` to, and `safeCallbackUrl()` applies them. Together:
 * a sign-in started on a live org host returns there; a return URL naming any
 * other host, a released or held name, or a host the lookup could not check
 * falls back to the landing route. With nothing configured, only paths are
 * followed, as before.
 *
 * @see lib/tenancy/sign-in-return.ts · lib/security/sanitize.ts
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const envState = vi.hoisted(() => ({
  BETTER_AUTH_URL: 'https://app.example.com',
  TENANCY_MODE: 'multi',
}));
vi.mock('@/lib/env', () => ({ env: envState }));

const db = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock('@/lib/db/client', () => ({ prisma: { orgSubdomain: { findUnique: db.findUnique } } }));

vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/app/subdomains', () => ({ appReservedSubdomains: [], initAppSubdomains: () => {} }));

import { signInReturnOrigins } from '@/lib/tenancy/sign-in-return';
import { __resetHostRoutingForTests, type HostRoutingConfig } from '@/lib/tenancy/host-routing';
import { safeCallbackUrl } from '@/lib/security/sanitize';
import { logger } from '@/lib/logging';

const INSTALL = 'https://app.example.com';
const ON: HostRoutingConfig = { parent: 'example.com', installHost: 'app.example.com' };
const OFF: HostRoutingConfig = { parent: null, installHost: 'app.example.com' };
const LANDING = '/dashboard';

/** What the sign-in form would navigate to after signing in. */
async function returnsTo(callbackUrl: string, config: HostRoutingConfig = ON): Promise<string> {
  const origins = await signInReturnOrigins(callbackUrl, config, INSTALL);
  return safeCallbackUrl(callbackUrl, LANDING, origins);
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetHostRoutingForTests();
  db.findUnique.mockImplementation(({ where }: { where: { name: string } }) => {
    const rows: Record<string, { status: string; org: { id: string; status: string } }> = {
      acme: { status: 'LIVE', org: { id: 'org-acme', status: 'ACTIVE' } },
      // A released name leaves this table for the 90-day hold, so `gone` has no row.
      held: { status: 'HELD_FOR_REVIEW', org: { id: 'org-held', status: 'ACTIVE' } },
      paused: { status: 'LIVE', org: { id: 'org-paused', status: 'SUSPENDED' } },
    };
    return Promise.resolve(rows[where.name] ?? null);
  });
});

describe('a sign-in started on an org host', () => {
  it('returns to a live org subdomain', async () => {
    expect(await returnsTo('https://acme.example.com/dashboard?tab=2')).toBe(
      'https://acme.example.com/dashboard?tab=2'
    );
  });

  it('returns to the install host', async () => {
    expect(await returnsTo('https://app.example.com/settings')).toBe(
      'https://app.example.com/settings'
    );
    expect(db.findUnique).not.toHaveBeenCalled();
  });

  it('refuses a released name, held for 90 days and live for no one', async () => {
    expect(await returnsTo('https://gone.example.com/')).toBe(LANDING);
    expect(db.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { name: 'gone' } })
    );
  });

  it('refuses a name held for review', async () => {
    expect(await returnsTo('https://held.example.com/')).toBe(LANDING);
  });

  it('refuses a suspended org’s name', async () => {
    expect(await returnsTo('https://paused.example.com/')).toBe(LANDING);
  });

  it('refuses a name no org holds', async () => {
    expect(await returnsTo('https://nobody.example.com/')).toBe(LANDING);
  });

  it('refuses any host outside the parent', async () => {
    expect(await returnsTo('https://evil.test/')).toBe(LANDING);
    expect(await returnsTo('https://acme.example.com.evil.test/')).toBe(LANDING);
    expect(await returnsTo('https://example.com/')).toBe(LANDING);
  });

  it('refuses a host two labels under the parent', async () => {
    expect(await returnsTo('https://a.acme.example.com/')).toBe(LANDING);
  });

  it('refuses another scheme or port than the install’s', async () => {
    expect(await returnsTo('http://acme.example.com/')).toBe(LANDING);
    expect(await returnsTo('https://acme.example.com:8443/')).toBe(LANDING);
    expect(await returnsTo('javascript:alert(1)')).toBe(LANDING);
  });

  it('refuses a URL carrying a username, even on a live host', async () => {
    expect(await returnsTo('https://evil.test@acme.example.com/')).toBe(LANDING);
  });

  it('falls back to the landing route when the host cannot be checked', async () => {
    db.findUnique.mockRejectedValueOnce(new Error('connection refused'));
    expect(await returnsTo('https://acme.example.com/')).toBe(LANDING);
    expect(logger.warn).toHaveBeenCalled();
  });

  it('still follows a root-relative path', async () => {
    expect(await returnsTo('/settings')).toBe('/settings');
  });
});

describe('with nothing configured', () => {
  it('allows no absolute origin and reads nothing', async () => {
    expect(await signInReturnOrigins('https://acme.example.com/', OFF, INSTALL)).toEqual([]);
    expect(await returnsTo('https://acme.example.com/', OFF)).toBe(LANDING);
    expect(await returnsTo('https://app.example.com/', OFF)).toBe(LANDING);
    expect(await returnsTo('/settings', OFF)).toBe('/settings');
    expect(db.findUnique).not.toHaveBeenCalled();
  });
});
