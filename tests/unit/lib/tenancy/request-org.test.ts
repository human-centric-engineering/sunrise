/**
 * Tests: lib/tenancy/request-org.ts — the server's own read of which org a
 * request names (§140 t-1138)
 *
 * The proxy does not see every path, so on an org host the server must not
 * take the org from a header. These run with the real host lookup and a
 * request whose headers are whatever a client sent, as on a path the proxy's
 * matcher skips: a forged `x-sunrise-org` on an org host is ignored, an
 * unknown host is a 404 and a failed lookup a 503, never the session's org.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/env', () => ({
  env: {
    BETTER_AUTH_URL: 'https://app.example.com',
    ORG_SUBDOMAINS_PARENT: 'example.com',
    TENANCY_MODE: 'multi',
  },
}));

const db = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock('@/lib/db/client', () => ({ prisma: { orgSubdomain: { findUnique: db.findUnique } } }));

const logged = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: logged.error, debug: vi.fn() },
}));

vi.mock('@/lib/app/subdomains', () => ({ appReservedSubdomains: [], initAppSubdomains: () => {} }));

const inbound = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock('next/headers', () => ({ headers: () => Promise.resolve(inbound.headers) }));

import { ForbiddenError, NotFoundError } from '@/lib/api/errors';
import { HostLookupError, __resetHostRoutingForTests } from '@/lib/tenancy/host-routing';
import {
  credentialHostRefusal,
  credentialServesHost,
  getRequestHostOrg,
  refuseCredentialOffHost,
  requestOrg,
  requestOrgOf,
} from '@/lib/tenancy/request-org';

function request(headers: Record<string, string>): void {
  inbound.headers = new Headers(headers);
}

/** The Request a handler is handed, for the credential checks. */
function handed(host: string): Request {
  return new Request(`https://${host}/api/v1/x`, { headers: { host } });
}

beforeEach(() => {
  __resetHostRoutingForTests();
  db.findUnique.mockReset();
  logged.error.mockReset();
});

describe('requestOrg on an org host', () => {
  it('answers the host’s org and ignores a forged x-sunrise-org', async () => {
    db.findUnique.mockResolvedValue({ status: 'LIVE', org: { id: 'org-acme', status: 'ACTIVE' } });
    request({ host: 'acme.example.com', 'x-sunrise-org': 'org-victim' });
    await expect(requestOrg()).resolves.toBe('org-acme');
  });

  it('is a 404 for a released, held or unknown name, whatever the header says', async () => {
    db.findUnique.mockResolvedValue(null);
    request({ host: 'gone.example.com', 'x-sunrise-org': 'org-acme' });
    await expect(requestOrg()).rejects.toBeInstanceOf(NotFoundError);
  });

  it('is a 404 for a host two labels deep, without a read', async () => {
    request({ host: 'a.acme.example.com', 'x-sunrise-org': 'org-acme' });
    await expect(requestOrg()).rejects.toBeInstanceOf(NotFoundError);
    expect(db.findUnique).not.toHaveBeenCalled();
  });

  it('is a 503 when the lookup fails, logged, and never the header’s org', async () => {
    db.findUnique.mockRejectedValue(new Error('connection refused'));
    request({ host: 'acme.example.com', 'x-sunrise-org': 'org-acme' });
    await expect(requestOrg()).rejects.toMatchObject({ status: 503 });
    await expect(requestOrg()).rejects.toBeInstanceOf(HostLookupError);
    expect(logged.error).toHaveBeenCalledWith(
      'Host lookup failed; refusing the request',
      expect.any(HostLookupError),
      { host: 'acme.example.com', reason: 'connection refused' }
    );
  });
});

describe('requestOrgOf, for headers kept from a request', () => {
  it('answers as requestOrg does, from the headers it is given', async () => {
    db.findUnique.mockResolvedValue({ status: 'LIVE', org: { id: 'org-acme', status: 'ACTIVE' } });
    // Not the current request's: that one may be over, or another person's.
    request({ host: 'app.example.com', 'x-sunrise-org': 'org-current' });
    const on = (headers: Record<string, string>) => requestOrgOf(new Headers(headers));
    await expect(on({ host: 'acme.example.com', 'x-sunrise-org': 'org-victim' })).resolves.toBe(
      'org-acme'
    );
    await expect(on({ host: 'app.example.com', 'x-sunrise-org': 'org-x' })).resolves.toBe('org-x');
    await expect(on({ host: 'app.example.com' })).resolves.toBeNull();
  });
});

describe('requestOrg off an org host', () => {
  it('reads the proxy’s x-sunrise-org on the install host, as before', async () => {
    request({ host: 'app.example.com', 'x-sunrise-org': 'org-from-resolver' });
    await expect(requestOrg()).resolves.toBe('org-from-resolver');
    expect(db.findUnique).not.toHaveBeenCalled();
  });

  it('answers null with no header', async () => {
    request({ host: 'app.example.com' });
    await expect(requestOrg()).resolves.toBeNull();
  });

  it('handles the bare parent and www as before', async () => {
    request({ host: 'www.example.com', 'x-sunrise-org': 'org-x' });
    await expect(requestOrg()).resolves.toBe('org-x');
    request({ host: 'example.com' });
    await expect(requestOrg()).resolves.toBeNull();
  });
});

describe('getRequestHostOrg', () => {
  it('answers the host’s org and kind on an org host', async () => {
    db.findUnique.mockResolvedValue({ status: 'LIVE', org: { id: 'org-acme', status: 'ACTIVE' } });
    request({ host: 'acme.example.com' });
    await expect(getRequestHostOrg()).resolves.toEqual({
      orgId: 'org-acme',
      hostKind: 'subdomain',
    });
  });

  it('never reads the header: null on the install host even when one is sent', async () => {
    request({ host: 'app.example.com', 'x-sunrise-org': 'org-x' });
    await expect(getRequestHostOrg()).resolves.toBeNull();
  });
});

describe('credentials on an org host', () => {
  beforeEach(() => {
    db.findUnique.mockResolvedValue({ status: 'LIVE', org: { id: 'org-acme', status: 'ACTIVE' } });
  });

  it('serves a credential of the host’s org', async () => {
    await expect(credentialServesHost(handed('acme.example.com'), 'org-acme')).resolves.toBe(true);
    await expect(
      refuseCredentialOffHost(handed('acme.example.com'), 'org-acme')
    ).resolves.toBeUndefined();
  });

  it('refuses another org’s credential with a 403', async () => {
    await expect(credentialServesHost(handed('acme.example.com'), 'org-other')).resolves.toBe(
      false
    );
    await expect(
      refuseCredentialOffHost(handed('acme.example.com'), 'org-other')
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('refuses an unbound platform credential', async () => {
    await expect(refuseCredentialOffHost(handed('acme.example.com'), null)).rejects.toBeInstanceOf(
      ForbiddenError
    );
  });

  it('reads the handed request, not the ambient request scope', async () => {
    request({ host: 'app.example.com' });
    await expect(credentialServesHost(handed('acme.example.com'), 'org-other')).resolves.toBe(
      false
    );
  });

  it('serves any credential off an org host', async () => {
    await expect(credentialServesHost(handed('app.example.com'), 'org-other')).resolves.toBe(true);
    await expect(credentialServesHost(handed('app.example.com'), null)).resolves.toBe(true);
  });
});

describe('credentialHostRefusal', () => {
  it('is null for a credential served here', async () => {
    db.findUnique.mockResolvedValue({ status: 'LIVE', org: { id: 'org-acme', status: 'ACTIVE' } });
    await expect(credentialHostRefusal(handed('acme.example.com'), 'org-acme')).resolves.toBeNull();
  });

  it('is a 403 for another org’s credential', async () => {
    db.findUnique.mockResolvedValue({ status: 'LIVE', org: { id: 'org-acme', status: 'ACTIVE' } });
    await expect(credentialHostRefusal(handed('acme.example.com'), 'org-other')).resolves.toEqual({
      status: 403,
      code: 'FORBIDDEN',
      message: 'This credential is not for this address',
    });
  });

  it('is the host’s 404 for a name no org holds, not a thrown error', async () => {
    db.findUnique.mockResolvedValue(null);
    await expect(
      credentialHostRefusal(handed('gone.example.com'), 'org-acme')
    ).resolves.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    });
  });

  it('is a 503 with retryAfter when the lookup fails, not a bare 500', async () => {
    db.findUnique.mockRejectedValue(new Error('connection refused'));
    await expect(
      credentialHostRefusal(handed('acme.example.com'), 'org-acme')
    ).resolves.toMatchObject({
      status: 503,
      code: 'HOST_UNAVAILABLE',
      retryAfter: 5,
    });
  });
});
