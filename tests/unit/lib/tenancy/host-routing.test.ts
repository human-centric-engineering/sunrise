/**
 * Tests: lib/tenancy/host-routing.ts — which org a host names (§140 t-1138)
 *
 * The three properties the spec puts first each have a test that fails when
 * the property is removed: a host names only an org that holds its name now
 * (held, released, unknown and suspended are all "no org"); a failed lookup
 * throws and is never cached, so it can never become a fallback; and with
 * nothing configured every host classifies as before and nothing is read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface EnvState {
  BETTER_AUTH_URL: string;
  ORG_SUBDOMAINS_PARENT?: string;
  TENANCY_MODE: 'single' | 'multi';
}
const envState = vi.hoisted((): EnvState => ({
  BETTER_AUTH_URL: 'https://app.example.com',
  ORG_SUBDOMAINS_PARENT: 'example.com',
  TENANCY_MODE: 'multi',
}));
vi.mock('@/lib/env', () => ({ env: envState }));

const db = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock('@/lib/db/client', () => ({ prisma: { orgSubdomain: { findUnique: db.findUnique } } }));

vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/app/subdomains', () => ({ appReservedSubdomains: [], initAppSubdomains: () => {} }));

import {
  HOST_FOUND_TTL_MS,
  HOST_LOOKUP_TIMEOUT_MS,
  HOST_NOT_FOUND_TTL_MS,
  HostLookupError,
  __resetHostRoutingForTests,
  classifyHost,
  forgetSubdomainHost,
  hostRoutingConfig,
  isHostRoutingEnabled,
  lookupSubdomainOrg,
  normaliseHost,
  resolveHostOrg,
  type HostRoutingConfig,
} from '@/lib/tenancy/host-routing';
import { getTenantContext } from '@/lib/tenancy/context';

const ON: HostRoutingConfig = { parent: 'example.com', installHost: 'app.example.com' };
const OFF: HostRoutingConfig = { parent: null, installHost: 'app.example.com' };

function liveRow(orgId = 'org-acme') {
  return { status: 'LIVE', org: { id: orgId, status: 'ACTIVE' } };
}

beforeEach(() => {
  __resetHostRoutingForTests();
  db.findUnique.mockReset();
  envState.BETTER_AUTH_URL = 'https://app.example.com';
  envState.ORG_SUBDOMAINS_PARENT = 'example.com';
  envState.TENANCY_MODE = 'multi';
});

afterEach(() => {
  vi.useRealTimers();
});

describe('normaliseHost', () => {
  it.each([
    ['Acme.Example.com', 'acme.example.com'],
    ['acme.example.com:3000', 'acme.example.com'],
    ['acme.example.com.', 'acme.example.com'],
    ['  acme.example.com  ', 'acme.example.com'],
    ['[::1]:3000', '[::1]'],
  ])('%s → %s', (raw, expected) => {
    expect(normaliseHost(raw)).toBe(expected);
  });

  it.each([null, undefined, ''])('answers null for %s', (raw) => {
    expect(normaliseHost(raw)).toBeNull();
  });
});

describe('classifyHost', () => {
  it('names one label under the parent as an org subdomain to look up', () => {
    expect(classifyHost('acme.example.com', ON)).toEqual({
      kind: 'subdomain',
      host: 'acme.example.com',
      name: 'acme',
    });
  });

  it('checks the install host first, so an install on app.<parent> is never an org named "app"', () => {
    expect(classifyHost('app.example.com:443', ON)).toEqual({ kind: 'install' });
  });

  it.each(['example.com', 'www.example.com', 'acme.other.test', 'my-app.vercel.app'])(
    'handles %s as before',
    (host) => {
      expect(classifyHost(host, ON)).toEqual({ kind: 'other' });
    }
  );

  it('refuses two or more labels under the parent without a lookup', () => {
    expect(classifyHost('a.acme.example.com', ON)).toEqual({
      kind: 'not-an-org',
      host: 'a.acme.example.com',
    });
  });

  it('refuses a label no org could hold without a lookup', () => {
    // Shorter than the three-character minimum.
    expect(classifyHost('ab.example.com', ON).kind).toBe('not-an-org');
    expect(classifyHost('-acme.example.com', ON).kind).toBe('not-an-org');
  });

  it('does not take a host that merely ends in the parent’s letters for one under it', () => {
    expect(classifyHost('acmeexample.com', ON)).toEqual({ kind: 'other' });
  });

  it('with routing off, never names an org subdomain', () => {
    expect(classifyHost('acme.example.com', OFF)).toEqual({ kind: 'other' });
    expect(classifyHost('a.acme.example.com', OFF)).toEqual({ kind: 'other' });
    expect(classifyHost('app.example.com', OFF)).toEqual({ kind: 'install' });
  });

  it('treats a missing Host as before', () => {
    expect(classifyHost(null, ON)).toEqual({ kind: 'other' });
  });
});

describe('hostRoutingConfig', () => {
  it('is on when ORG_SUBDOMAINS_PARENT is set at multi, normalised', () => {
    envState.ORG_SUBDOMAINS_PARENT = 'Example.COM.';
    expect(hostRoutingConfig()).toEqual({ parent: 'example.com', installHost: 'app.example.com' });
    expect(isHostRoutingEnabled()).toBe(true);
  });

  it('is off when ORG_SUBDOMAINS_PARENT is unset', () => {
    envState.ORG_SUBDOMAINS_PARENT = undefined;
    expect(hostRoutingConfig().parent).toBeNull();
    expect(isHostRoutingEnabled()).toBe(false);
  });

  it('is off at single even with a parent set', () => {
    envState.TENANCY_MODE = 'single';
    expect(isHostRoutingEnabled()).toBe(false);
  });

  it('reads the install host from BETTER_AUTH_URL, without its port', () => {
    envState.BETTER_AUTH_URL = 'http://localhost:3000';
    expect(hostRoutingConfig().installHost).toBe('localhost');
  });
});

describe('lookupSubdomainOrg', () => {
  it('answers the org holding a LIVE name of an ACTIVE org', async () => {
    db.findUnique.mockResolvedValue(liveRow('org-acme'));
    await expect(lookupSubdomainOrg('acme.example.com', 'acme')).resolves.toBe('org-acme');
    expect(db.findUnique).toHaveBeenCalledWith({
      where: { name: 'acme' },
      select: { status: true, org: { select: { id: true, status: true } } },
    });
  });

  it('reads in the system scope, since the row is what tells it the org', async () => {
    let scope: unknown;
    db.findUnique.mockImplementation(() => {
      scope = getTenantContext();
      return Promise.resolve(liveRow());
    });
    await lookupSubdomainOrg('acme.example.com', 'acme');
    expect(scope).toEqual({ orgId: null, source: 'system' });
  });

  it.each([
    ['unknown', null],
    ['held for review', { status: 'HELD_FOR_REVIEW', org: { id: 'org-acme', status: 'ACTIVE' } }],
    ['of a suspended org', { status: 'LIVE', org: { id: 'org-acme', status: 'SUSPENDED' } }],
  ])('answers null for a name %s', async (_label, row) => {
    db.findUnique.mockResolvedValue(row);
    await expect(lookupSubdomainOrg('acme.example.com', 'acme')).resolves.toBeNull();
  });

  it('throws HostLookupError when the read fails, and never caches it', async () => {
    db.findUnique.mockRejectedValueOnce(new Error('connection refused'));
    const failed = lookupSubdomainOrg('acme.example.com', 'acme');
    await expect(failed).rejects.toBeInstanceOf(HostLookupError);
    await expect(failed).rejects.toMatchObject({
      status: 503,
      host: 'acme.example.com',
      reason: 'connection refused',
    });

    db.findUnique.mockResolvedValueOnce(liveRow('org-acme'));
    await expect(lookupSubdomainOrg('acme.example.com', 'acme')).resolves.toBe('org-acme');
    expect(db.findUnique).toHaveBeenCalledTimes(2);
  });

  it('treats a read slower than the timeout as a failed lookup', async () => {
    vi.useFakeTimers();
    db.findUnique.mockReturnValue(new Promise(() => {}));
    const pending = lookupSubdomainOrg('acme.example.com', 'acme');
    const settled = expect(pending).rejects.toBeInstanceOf(HostLookupError);
    await vi.advanceTimersByTimeAsync(HOST_LOOKUP_TIMEOUT_MS);
    await settled;
  });

  it('keeps a found answer for 30 seconds', async () => {
    db.findUnique.mockResolvedValue(liveRow('org-acme'));
    const t0 = 1_000_000;
    await lookupSubdomainOrg('acme.example.com', 'acme', t0);
    await lookupSubdomainOrg('acme.example.com', 'acme', t0 + HOST_FOUND_TTL_MS - 1);
    expect(db.findUnique).toHaveBeenCalledTimes(1);
    await lookupSubdomainOrg('acme.example.com', 'acme', t0 + HOST_FOUND_TTL_MS);
    expect(db.findUnique).toHaveBeenCalledTimes(2);
  });

  it('keeps a not-found answer for 10 seconds only', async () => {
    db.findUnique.mockResolvedValue(null);
    const t0 = 1_000_000;
    await lookupSubdomainOrg('ghost.example.com', 'ghost', t0);
    await lookupSubdomainOrg('ghost.example.com', 'ghost', t0 + HOST_NOT_FOUND_TTL_MS - 1);
    expect(db.findUnique).toHaveBeenCalledTimes(1);
    await lookupSubdomainOrg('ghost.example.com', 'ghost', t0 + HOST_NOT_FOUND_TTL_MS);
    expect(db.findUnique).toHaveBeenCalledTimes(2);
  });

  it('shares one read between concurrent misses', async () => {
    db.findUnique.mockResolvedValue(liveRow());
    await Promise.all([
      lookupSubdomainOrg('acme.example.com', 'acme'),
      lookupSubdomainOrg('acme.example.com', 'acme'),
    ]);
    expect(db.findUnique).toHaveBeenCalledTimes(1);
  });

  it('gives every caller sharing a failed read a HostLookupError, not only the first', async () => {
    db.findUnique.mockRejectedValueOnce(new Error('connection refused'));
    const results = await Promise.allSettled([
      lookupSubdomainOrg('acme.example.com', 'acme'),
      lookupSubdomainOrg('acme.example.com', 'acme'),
    ]);
    expect(db.findUnique).toHaveBeenCalledTimes(1);
    for (const result of results) {
      expect(result.status).toBe('rejected');
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(HostLookupError);
    }
  });

  it('forgetSubdomainHost makes the next request read again at once', async () => {
    db.findUnique.mockResolvedValueOnce(liveRow('org-acme'));
    await lookupSubdomainOrg('acme.example.com', 'acme');
    forgetSubdomainHost('acme');
    db.findUnique.mockResolvedValueOnce(null);
    await expect(lookupSubdomainOrg('acme.example.com', 'acme')).resolves.toBeNull();
  });
});

describe('resolveHostOrg', () => {
  it('answers the org for a live subdomain', async () => {
    db.findUnique.mockResolvedValue(liveRow('org-acme'));
    await expect(resolveHostOrg('acme.example.com:443', ON)).resolves.toEqual({
      kind: 'org',
      orgId: 'org-acme',
      hostKind: 'subdomain',
      host: 'acme.example.com',
      name: 'acme',
    });
  });

  it('answers unknown for a name no org holds, and for a host two labels deep without a read', async () => {
    db.findUnique.mockResolvedValue(null);
    await expect(resolveHostOrg('ghost.example.com', ON)).resolves.toEqual({
      kind: 'unknown',
      host: 'ghost.example.com',
    });
    await expect(resolveHostOrg('a.b.example.com', ON)).resolves.toEqual({
      kind: 'unknown',
      host: 'a.b.example.com',
    });
    expect(db.findUnique).toHaveBeenCalledTimes(1);
  });

  it('lets a failed lookup throw rather than answer', async () => {
    db.findUnique.mockRejectedValue(new Error('timeout'));
    await expect(resolveHostOrg('acme.example.com', ON)).rejects.toBeInstanceOf(HostLookupError);
  });

  it('with nothing configured, reads nothing for any host', async () => {
    envState.ORG_SUBDOMAINS_PARENT = undefined;
    for (const host of ['acme.example.com', 'a.b.example.com', 'app.example.com', null]) {
      const answer = await resolveHostOrg(host);
      expect(['install', 'other']).toContain(answer.kind);
    }
    expect(db.findUnique).not.toHaveBeenCalled();
  });
});
