/**
 * Tests: lib/tenancy/subdomains.ts — claiming, releasing and reclaiming a
 * name, the primary, and staff review (§140 t-1136)
 *
 * Each name rule has a test that fails when the rule is removed: the
 * refusal's class is asserted, and so is that nothing was written. The store
 * is `tests/helpers/subdomain-store.ts`, which keeps real rows and enforces
 * the unique indexes, so "which name is primary" and "which live name is
 * oldest" are answered by the code under test, not by a canned double.
 *
 * Two orgs claiming one name at the same moment are run concurrently here
 * against the store's unique index; the same race against Postgres is the
 * smoke script `scripts/smoke/subdomain-claims.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSubdomainStore, orgRow } from '@/tests/helpers/subdomain-store';

const store = vi.hoisted((): { current: unknown } => ({ current: null }));
vi.mock('@/lib/db/client', () => ({
  get prisma() {
    return store.current;
  },
}));

vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// The host cache (§140 t-1138): each change drops the name's cached answer.
const hostCache = vi.hoisted(() => ({ forgetSubdomainHost: vi.fn() }));
vi.mock('@/lib/tenancy/host-routing', () => hostCache);

const notices = vi.hoisted(() => ({ emailOwnersPrimaryRemoved: vi.fn() }));
vi.mock('@/lib/tenancy/subdomain-notices', () => notices);

// The app's reserved names, set per test. A factory rather than the real
// scaffold: tests/setup.ts pins the seam, and only its own readers restore it.
const app = vi.hoisted(() => ({ reserved: [] as string[] }));
vi.mock('@/lib/app/subdomains', () => ({
  get appReservedSubdomains() {
    return app.reserved;
  },
  initAppSubdomains: () => {},
}));

import {
  approveSubdomain,
  blockSubdomainName,
  claimSubdomain,
  clearSubdomainHold,
  holdNamesOfErasedOrg,
  listOrgSubdomains,
  refuseSubdomain,
  releaseSubdomain,
  revokeSubdomain,
  setPrimarySubdomain,
  SubdomainError,
  SUBDOMAIN_HOLD_DAYS,
} from '@/lib/tenancy/subdomains';
import {
  registerSubdomainNameCheck,
  __resetSubdomainNamesForTests,
} from '@/lib/tenancy/subdomain-names';
import { METER_LIMIT_REASON } from '@/lib/tenancy/meters';

const A = 'cmorg0000000000000000orga';
const B = 'cmorg0000000000000000orgb';
const ACTOR = { userId: 'cmuser00000000000000actor' };
const STAFF = { userId: 'cmuser00000000000000staff' };
const NOW = new Date('2026-12-01T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

let rows: ReturnType<typeof createSubdomainStore>['rows'];

beforeEach(() => {
  const created = createSubdomainStore();
  rows = created.rows;
  store.current = created.prisma;
  rows.orgs.push(orgRow(A, { subdomainsLimit: 5 }), orgRow(B, { subdomainsLimit: 5 }));
  app.reserved = [];
  __resetSubdomainNamesForTests();
  notices.emailOwnersPrimaryRemoved.mockReset();
  hostCache.forgetSubdomainHost.mockReset();
  notices.emailOwnersPrimaryRemoved.mockResolvedValue(undefined);
});

async function refusal(fn: () => Promise<unknown>): Promise<SubdomainError> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof SubdomainError) return err;
    throw err;
  }
  throw new Error('expected a SubdomainError, and nothing was thrown');
}

const claim = (orgId: string, name: string, now: Date = NOW) =>
  claimSubdomain(orgId, name, ACTOR, now);

const live = (name: string, orgId: string, over: Record<string, unknown> = {}) => ({
  id: `cmsub${name.padEnd(20, '0')}`,
  orgId,
  name,
  status: 'LIVE',
  primaryOrgId: null,
  liveAt: NOW,
  claimedById: null,
  reviewedById: null,
  reviewedAt: null,
  createdAt: NOW,
  updatedAt: NOW,
  ...over,
});

describe('claimSubdomain — the name rules, each refusing what it should', () => {
  it.each([
    ['too short', 'ab'],
    ['punycode', 'xn--80ak6aa92e'],
    ['a double hyphen', 'acme--corp'],
    ['a leading digit', '1acme'],
    ['a trailing hyphen', 'acme-'],
    ['a dot', 'acme.corp'],
    ['64 characters', `a${'b'.repeat(63)}`],
  ])('refuses %s as not allowed, writing nothing', async (_label, name) => {
    const err = await refusal(() => claim(A, name));
    expect(err.status).toBe(409);
    expect(err.details).toEqual({ reason: 'not_allowed' });
    expect(rows.subdomains).toHaveLength(0);
  });

  it('trims and lower-cases before the rules read the name', async () => {
    const { subdomain } = await claim(A, '  AcMe  ');
    expect(subdomain.name).toBe('acme');
  });

  it('refuses a name on the platform reserved list', async () => {
    const err = await refusal(() => claim(A, 'admin'));
    expect(err.details).toEqual({ reason: 'not_allowed' });
    expect(rows.subdomains).toHaveLength(0);
  });

  it('refuses the install host’s own label', async () => {
    // tests run with BETTER_AUTH_URL on localhost, which is also on the list;
    // the label rule is tested apart in subdomain-names.test.ts.
    const err = await refusal(() => claim(A, 'localhost'));
    expect(err.details).toEqual({ reason: 'not_allowed' });
  });

  it('refuses a name the app reserves, and allows it once the app stops reserving it', async () => {
    app.reserved = ['reports'];
    const err = await refusal(() => claim(A, 'reports'));
    expect(err.details).toEqual({ reason: 'not_allowed' });
    expect(rows.subdomains).toHaveLength(0);

    app.reserved = [];
    await expect(claim(A, 'reports')).resolves.toMatchObject({ subdomain: { name: 'reports' } });
  });

  it('refuses a name staff have blocked', async () => {
    rows.blocked.push({ id: 'cmblk', name: 'acme', reason: 'abuse', blockedById: null });
    const err = await refusal(() => claim(A, 'acme'));
    expect(err.details).toEqual({ reason: 'not_allowed' });
    expect(rows.subdomains).toHaveLength(0);
  });

  it('refuses a name another org holds as taken', async () => {
    rows.subdomains.push(live('acme', B, { primaryOrgId: B }));
    const err = await refusal(() => claim(A, 'acme'));
    expect(err.details).toEqual({ reason: 'taken' });
    expect(rows.subdomains).toHaveLength(1);
  });

  it('refuses a name another org has awaiting review as taken', async () => {
    rows.subdomains.push(live('acme', B, { status: 'HELD_FOR_REVIEW', liveAt: null }));
    const err = await refusal(() => claim(A, 'acme'));
    expect(err.details).toEqual({ reason: 'taken' });
  });

  it('tells an org a name it already holds is its own, not taken', async () => {
    rows.subdomains.push(live('acme', A, { primaryOrgId: A }));
    const err = await refusal(() => claim(A, 'acme'));
    expect(err.code).toBe('SUBDOMAIN_ALREADY_HELD');
  });

  it('refuses a name another org released inside its hold as not available yet', async () => {
    rows.holds.push({
      id: 'cmhold',
      name: 'acme',
      orgId: B,
      revoked: false,
      heldUntil: new Date(NOW.getTime() + DAY),
    });
    const err = await refusal(() => claim(A, 'acme'));
    expect(err.details).toEqual({ reason: 'not_available_yet' });
    expect(rows.subdomains).toHaveLength(0);
    expect(rows.holds).toHaveLength(1);
  });

  it('refuses a hold whose org was erased to everyone', async () => {
    rows.holds.push({
      id: 'cmhold',
      name: 'acme',
      orgId: null,
      revoked: false,
      heldUntil: new Date(NOW.getTime() + DAY),
    });
    expect((await refusal(() => claim(A, 'acme'))).details).toEqual({
      reason: 'not_available_yet',
    });
  });

  it('refuses a revoked name to the org it was revoked from', async () => {
    rows.holds.push({
      id: 'cmhold',
      name: 'acme',
      orgId: A,
      revoked: true,
      heldUntil: new Date(NOW.getTime() + DAY),
    });
    const err = await refusal(() => claim(A, 'acme'));
    expect(err.details).toEqual({ reason: 'not_available_yet' });
    expect(rows.holds).toHaveLength(1);
  });

  it('frees a name whose hold has expired, and drops the hold', async () => {
    rows.holds.push({
      id: 'cmhold',
      name: 'acme',
      orgId: B,
      revoked: false,
      heldUntil: new Date(NOW.getTime() - 1),
    });
    const { subdomain, reclaimed } = await claim(A, 'acme');
    expect(subdomain).toMatchObject({ name: 'acme', orgId: A, status: 'LIVE' });
    expect(reclaimed).toBe(false);
    expect(rows.holds).toHaveLength(0);
  });

  it('refuses the org a name past its limit, as a meter refusal', async () => {
    rows.orgs[0].settings = { quotas: { meters: { subdomains: 2 } } };
    await claim(A, 'one');
    await claim(A, 'two');
    const err = await refusal(() => claim(A, 'three'));
    expect(err.status).toBe(403);
    expect(err.details).toMatchObject({
      reason: METER_LIMIT_REASON,
      meter: 'subdomains',
      used: 2,
      limit: 2,
    });
    expect(rows.subdomains.map((r) => r.name)).toEqual(['one', 'two']);
  });

  it('limits an org with no limit set to one name', async () => {
    rows.orgs[0].settings = null;
    await claim(A, 'first');
    const err = await refusal(() => claim(A, 'second'));
    expect(err.details).toMatchObject({ reason: METER_LIMIT_REASON, used: 1, limit: 1 });
    expect(rows.subdomains).toHaveLength(1);
  });

  it('counts a name awaiting review against the limit', async () => {
    rows.orgs[0].settings = null;
    rows.subdomains.push(live('held', A, { status: 'HELD_FOR_REVIEW', liveAt: null }));
    expect((await refusal(() => claim(A, 'second'))).details).toMatchObject({ used: 1, limit: 1 });
  });

  it('refuses, and writes nothing, when the limit cannot be read', async () => {
    rows.orgs.splice(0, 1); // the org row is gone: no limit to read
    const err = await refusal(() => claim(A, 'acme'));
    expect(err.status).toBe(503);
    expect(err.code).toBe('SUBDOMAIN_LIMIT_UNREADABLE');
    expect(rows.subdomains).toHaveLength(0);
  });

  it('runs the rules in order: a blocked, held name is "not allowed", not "not available yet"', async () => {
    rows.blocked.push({ id: 'cmblk', name: 'acme', reason: 'abuse', blockedById: null });
    rows.holds.push({
      id: 'cmhold',
      name: 'acme',
      orgId: B,
      revoked: false,
      heldUntil: new Date(NOW.getTime() + DAY),
    });
    expect((await refusal(() => claim(A, 'acme'))).details).toEqual({ reason: 'not_allowed' });
  });

  it('does not ask the app’s check about a name an earlier rule refused', async () => {
    const check = vi.fn(() => 'allow' as const);
    registerSubdomainNameCheck(check);
    rows.subdomains.push(live('acme', B));
    await refusal(() => claim(A, 'acme'));
    await refusal(() => claim(A, 'admin'));
    expect(check).not.toHaveBeenCalled();
  });
});

describe('claimSubdomain — what a successful claim writes', () => {
  it('makes the org’s first live name its primary, and later ones not', async () => {
    const first = await claim(A, 'first');
    const second = await claim(A, 'second');
    expect(first.subdomain).toMatchObject({ status: 'LIVE', primary: true });
    expect(second.subdomain).toMatchObject({ status: 'LIVE', primary: false });
    expect(rows.subdomains.find((r) => r.name === 'first')).toMatchObject({
      primaryOrgId: A,
      liveAt: NOW,
      claimedById: ACTOR.userId,
    });
  });

  it('lets the org take back a name it released, inside the hold', async () => {
    await claim(A, 'acme');
    const id = String(rows.subdomains[0].id);
    await releaseSubdomain(A, id, ACTOR, NOW);
    expect(rows.holds).toHaveLength(1);

    const later = new Date(NOW.getTime() + 10 * DAY);
    const { subdomain, reclaimed } = await claim(A, 'acme', later);
    expect(reclaimed).toBe(true);
    expect(subdomain).toMatchObject({ name: 'acme', status: 'LIVE', primary: true });
    expect(rows.holds).toHaveLength(0);
  });

  it('a double submit of one org’s claim is told the org already holds it, not "taken"', async () => {
    const results = await Promise.allSettled([claim(A, 'acme'), claim(A, 'acme')]);
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect((lost[0].reason as SubdomainError).code).toBe('SUBDOMAIN_ALREADY_HELD');
    expect(rows.subdomains).toHaveLength(1);
  });

  it('of two orgs claiming one name at once, exactly one wins and the other is told "taken"', async () => {
    const results = await Promise.allSettled([claim(A, 'acme'), claim(B, 'acme')]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0].reason).toBeInstanceOf(SubdomainError);
    expect((lost[0].reason as SubdomainError).details).toEqual({ reason: 'taken' });
    expect(rows.subdomains).toHaveLength(1);
  });
});

describe('claimSubdomain — the app’s name check', () => {
  it('creates the name awaiting review, not live and not primary, when the check holds it', async () => {
    registerSubdomainNameCheck(() => 'hold');
    const { subdomain } = await claim(A, 'acme');
    expect(subdomain).toMatchObject({ status: 'HELD_FOR_REVIEW', primary: false, liveAt: null });
  });

  it('holds the name for review when the check throws', async () => {
    registerSubdomainNameCheck(() => {
      throw new Error('filter service down');
    });
    const { subdomain } = await claim(A, 'acme');
    expect(subdomain.status).toBe('HELD_FOR_REVIEW');
  });

  it('holds the name for review when the check answers something else', async () => {
    registerSubdomainNameCheck(() => 'yes' as never);
    expect((await claim(A, 'acme')).subdomain.status).toBe('HELD_FOR_REVIEW');
  });

  it('refuses as not allowed when the check refuses, writing nothing', async () => {
    registerSubdomainNameCheck(async () => 'refuse' as const);
    const err = await refusal(() => claim(A, 'acme'));
    expect(err.details).toEqual({ reason: 'not_allowed' });
    expect(rows.subdomains).toHaveLength(0);
  });

  it('asks the check with the org claiming', async () => {
    const check = vi.fn(() => 'allow' as const);
    registerSubdomainNameCheck(check);
    await claim(A, 'acme');
    expect(check).toHaveBeenCalledWith('acme', { orgId: A });
  });

  it('a staff approval makes a held name live, and primary when the org has none', async () => {
    registerSubdomainNameCheck(() => 'hold');
    const { subdomain } = await claim(A, 'acme');
    const approved = await approveSubdomain(subdomain.id, STAFF, NOW);
    expect(approved).toMatchObject({ status: 'LIVE', primary: true, liveAt: NOW });
    expect(rows.subdomains[0]).toMatchObject({ reviewedById: STAFF.userId, reviewedAt: NOW });
  });

  it('a staff approval of a second name leaves the existing primary primary', async () => {
    await claim(A, 'first');
    registerSubdomainNameCheck(() => 'hold');
    const { subdomain } = await claim(A, 'second');
    const approved = await approveSubdomain(subdomain.id, STAFF, NOW);
    expect(approved.primary).toBe(false);
    expect(rows.subdomains.find((r) => r.name === 'first')?.primaryOrgId).toBe(A);
  });

  it('a staff refusal frees a held name with no hold', async () => {
    registerSubdomainNameCheck(() => 'hold');
    const { subdomain } = await claim(A, 'acme');
    await refuseSubdomain(subdomain.id, STAFF);
    expect(rows.subdomains).toHaveLength(0);
    expect(rows.holds).toHaveLength(0);
  });

  it('approving or refusing a live name is refused', async () => {
    const { subdomain } = await claim(A, 'acme');
    expect((await refusal(() => approveSubdomain(subdomain.id, STAFF))).code).toBe(
      'SUBDOMAIN_NOT_HELD_FOR_REVIEW'
    );
    expect((await refusal(() => refuseSubdomain(subdomain.id, STAFF))).code).toBe(
      'SUBDOMAIN_NOT_HELD_FOR_REVIEW'
    );
  });
});

describe('releaseSubdomain', () => {
  it('holds a live name for 90 days, for the org that released it', async () => {
    const { subdomain } = await claim(A, 'acme');
    const released = await releaseSubdomain(A, subdomain.id, ACTOR, NOW);
    expect(released.heldUntil).toEqual(new Date(NOW.getTime() + SUBDOMAIN_HOLD_DAYS * DAY));
    expect(rows.subdomains).toHaveLength(0);
    expect(rows.holds).toEqual([
      expect.objectContaining({ name: 'acme', orgId: A, revoked: false }),
    ]);
  });

  it('frees a name awaiting review at once', async () => {
    registerSubdomainNameCheck(() => 'hold');
    const { subdomain } = await claim(A, 'acme');
    const released = await releaseSubdomain(A, subdomain.id, ACTOR, NOW);
    expect(released.heldUntil).toBeNull();
    expect(rows.holds).toHaveLength(0);
  });

  it('refuses to release the primary while the org holds another live name', async () => {
    const first = await claim(A, 'first');
    await claim(A, 'second');
    const err = await refusal(() => releaseSubdomain(A, first.subdomain.id, ACTOR, NOW));
    expect(err.code).toBe('SUBDOMAIN_PRIMARY_IN_USE');
    expect(rows.subdomains).toHaveLength(2);
  });

  it('releases the primary when it is the org’s only live name', async () => {
    const { subdomain } = await claim(A, 'only');
    await expect(releaseSubdomain(A, subdomain.id, ACTOR, NOW)).resolves.toMatchObject({
      name: 'only',
    });
  });

  it('refuses a release past the reclaimable-hold cap, keeping the name', async () => {
    rows.orgs[0].settings = null; // limit one
    const first = await claim(A, 'first');
    await releaseSubdomain(A, first.subdomain.id, ACTOR, NOW);
    const second = await claim(A, 'second');
    const err = await refusal(() => releaseSubdomain(A, second.subdomain.id, ACTOR, NOW));
    expect(err.code).toBe('SUBDOMAIN_HOLD_LIMIT');
    expect(err.details).toEqual({ holds: 1, limit: 1 });
    expect(rows.subdomains.map((r) => r.name)).toEqual(['second']);
    expect(rows.holds.map((h) => h.name)).toEqual(['first']);
  });

  it('does not count a revoked hold or an expired one toward the cap', async () => {
    rows.orgs[0].settings = null;
    rows.holds.push(
      {
        id: 'h1',
        name: 'revoked',
        orgId: A,
        revoked: true,
        heldUntil: new Date(NOW.getTime() + DAY),
      },
      {
        id: 'h2',
        name: 'expired',
        orgId: A,
        revoked: false,
        heldUntil: new Date(NOW.getTime() - 1),
      }
    );
    const { subdomain } = await claim(A, 'acme');
    await expect(releaseSubdomain(A, subdomain.id, ACTOR, NOW)).resolves.toMatchObject({
      name: 'acme',
    });
  });

  it('does not find another org’s name', async () => {
    const { subdomain } = await claim(B, 'acme');
    expect((await refusal(() => releaseSubdomain(A, subdomain.id, ACTOR, NOW))).code).toBe(
      'SUBDOMAIN_NOT_FOUND'
    );
    expect(rows.subdomains).toHaveLength(1);
  });
});

describe('setPrimarySubdomain', () => {
  it('moves the primary to another live name', async () => {
    await claim(A, 'first');
    const second = await claim(A, 'second');
    const updated = await setPrimarySubdomain(A, second.subdomain.id, ACTOR);
    expect(updated.primary).toBe(true);
    expect(rows.subdomains.filter((r) => r.primaryOrgId === A).map((r) => r.name)).toEqual([
      'second',
    ]);
  });

  it('refuses a name awaiting review', async () => {
    await claim(A, 'first');
    registerSubdomainNameCheck(() => 'hold');
    const held = await claim(A, 'second');
    expect((await refusal(() => setPrimarySubdomain(A, held.subdomain.id, ACTOR))).code).toBe(
      'SUBDOMAIN_NOT_LIVE'
    );
  });
});

describe('revokeSubdomain and blockSubdomainName — staff taking a name away', () => {
  it('revoking the primary makes the oldest remaining live name primary, and tells the owners', async () => {
    rows.subdomains.push(
      live('primary', A, { primaryOrgId: A, liveAt: new Date(NOW.getTime() - 5 * DAY) }),
      live('newer', A, { liveAt: new Date(NOW.getTime() - 1 * DAY) }),
      live('older', A, { liveAt: new Date(NOW.getTime() - 3 * DAY) }),
      live('pending', A, { status: 'HELD_FOR_REVIEW', liveAt: null })
    );
    const taken = await revokeSubdomain(String(rows.subdomains[0].id), STAFF, NOW);
    expect(taken).toMatchObject({ wasLive: true, wasPrimary: true, newPrimary: 'older' });
    expect(rows.subdomains.find((r) => r.name === 'older')?.primaryOrgId).toBe(A);
    expect(rows.subdomains.filter((r) => r.primaryOrgId !== null)).toHaveLength(1);
    expect(notices.emailOwnersPrimaryRemoved).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: A, name: 'primary', newPrimary: 'older' })
    );
  });

  it('holds a revoked name as revoked, so its org cannot reclaim it', async () => {
    const { subdomain } = await claim(A, 'acme');
    await revokeSubdomain(subdomain.id, STAFF, NOW);
    expect(rows.holds).toEqual([
      expect.objectContaining({ name: 'acme', orgId: A, revoked: true }),
    ]);
    expect((await refusal(() => claim(A, 'acme'))).details).toEqual({
      reason: 'not_available_yet',
    });
  });

  it('revoking a name that is not the primary tells nobody and moves nothing', async () => {
    await claim(A, 'first');
    const second = await claim(A, 'second');
    const taken = await revokeSubdomain(second.subdomain.id, STAFF, NOW);
    expect(taken).toMatchObject({ wasPrimary: false, newPrimary: null });
    expect(rows.subdomains.find((r) => r.name === 'first')?.primaryOrgId).toBe(A);
    expect(notices.emailOwnersPrimaryRemoved).not.toHaveBeenCalled();
  });

  it('revoking the only live name leaves the org with no primary', async () => {
    const { subdomain } = await claim(A, 'only');
    const taken = await revokeSubdomain(subdomain.id, STAFF, NOW);
    expect(taken).toMatchObject({ wasPrimary: true, newPrimary: null });
    expect(rows.subdomains).toHaveLength(0);
  });

  it('a failed owner email does not undo the revocation', async () => {
    notices.emailOwnersPrimaryRemoved.mockRejectedValue(new Error('mail down'));
    const { subdomain } = await claim(A, 'only');
    await expect(revokeSubdomain(subdomain.id, STAFF, NOW)).resolves.toMatchObject({
      name: 'only',
    });
    expect(rows.holds).toHaveLength(1);
  });

  it('blocking a name an org holds takes it away in the same change', async () => {
    rows.subdomains.push(
      live('acme', A, { primaryOrgId: A, liveAt: new Date(NOW.getTime() - 2 * DAY) }),
      live('other', A, { liveAt: new Date(NOW.getTime() - DAY) })
    );
    const { blocked, takenAway } = await blockSubdomainName(' ACME ', 'trademark', STAFF, NOW);
    expect(blocked).toMatchObject({ name: 'acme', reason: 'trademark' });
    expect(takenAway).toMatchObject({ orgId: A, wasPrimary: true, newPrimary: 'other' });
    expect(rows.holds).toEqual([expect.objectContaining({ name: 'acme', revoked: true })]);
    expect((await refusal(() => claim(B, 'acme'))).details).toEqual({ reason: 'not_allowed' });
  });

  it('refuses to block a name twice, or one that is not a label', async () => {
    await blockSubdomainName('acme', 'abuse', STAFF, NOW);
    expect((await refusal(() => blockSubdomainName('acme', 'again', STAFF, NOW))).code).toBe(
      'SUBDOMAIN_ALREADY_BLOCKED'
    );
    expect((await refusal(() => blockSubdomainName('a.b', 'x', STAFF, NOW))).code).toBe(
      'SUBDOMAIN_NAME_INVALID'
    );
  });

  it('clearing a revoked name’s hold lets its org claim it again', async () => {
    const { subdomain } = await claim(A, 'acme');
    await revokeSubdomain(subdomain.id, STAFF, NOW);
    await expect(clearSubdomainHold('acme', STAFF)).resolves.toMatchObject({
      orgId: A,
      revoked: true,
    });
    await expect(claim(A, 'acme')).resolves.toMatchObject({ reclaimed: false });
  });
});

describe('listOrgSubdomains', () => {
  it('lists the org’s own names primary first, its unexpired holds, and its limit', async () => {
    await claim(A, 'first');
    await claim(A, 'second');
    await claim(B, 'theirs');
    rows.holds.push(
      {
        id: 'h1',
        name: 'gone',
        orgId: A,
        revoked: false,
        heldUntil: new Date(NOW.getTime() + DAY),
      },
      {
        id: 'h2',
        name: 'taken',
        orgId: A,
        revoked: true,
        heldUntil: new Date(NOW.getTime() + DAY),
      },
      { id: 'h3', name: 'old', orgId: A, revoked: false, heldUntil: new Date(NOW.getTime() - 1) }
    );
    const view = await listOrgSubdomains(A, NOW);
    expect(view.subdomains.map((s) => [s.name, s.primary])).toEqual([
      ['first', true],
      ['second', false],
    ]);
    expect(view.holds).toEqual([
      expect.objectContaining({ name: 'gone', reclaimable: true }),
      expect.objectContaining({ name: 'taken', reclaimable: false }),
    ]);
    expect(view).toMatchObject({ used: 2, limit: 5 });
  });
});

describe('holdNamesOfErasedOrg', () => {
  it('holds each live name with no org id, and clears the org id from its holds', async () => {
    rows.holds.push({
      id: 'h1',
      name: 'released',
      orgId: A,
      revoked: false,
      heldUntil: new Date(NOW.getTime() + DAY),
    });
    const db = store.current as Parameters<typeof holdNamesOfErasedOrg>[0];
    await expect(holdNamesOfErasedOrg(db, A, ['acme'], NOW)).resolves.toEqual({
      held: 1,
      cleared: 1,
    });
    expect(rows.holds.every((h) => h.orgId === null)).toBe(true);
    expect(rows.holds.map((h) => h.name).sort()).toEqual(['acme', 'released']);
    // Nobody may claim it, its old org included.
    expect((await refusal(() => claim(B, 'acme'))).details).toEqual({
      reason: 'not_available_yet',
    });
  });
});

describe('the host cache (§140 t-1138)', () => {
  it('drops a claimed name’s cached answer, so it resolves at once', async () => {
    await claim(A, 'acme');
    expect(hostCache.forgetSubdomainHost).toHaveBeenCalledWith('acme');
  });

  it('drops a released name’s cached answer', async () => {
    const { subdomain } = await claim(A, 'acme');
    hostCache.forgetSubdomainHost.mockClear();
    await releaseSubdomain(A, subdomain.id, ACTOR, NOW);
    expect(hostCache.forgetSubdomainHost).toHaveBeenCalledWith('acme');
  });

  it('drops an approved or refused name’s cached answer', async () => {
    registerSubdomainNameCheck(() => 'hold');
    const first = await claim(A, 'acme');
    const second = await claim(A, 'beta');
    hostCache.forgetSubdomainHost.mockClear();
    await approveSubdomain(first.subdomain.id, STAFF, NOW);
    await refuseSubdomain(second.subdomain.id, STAFF);
    expect(hostCache.forgetSubdomainHost.mock.calls).toEqual([['acme'], ['beta']]);
  });

  it('drops a revoked or blocked name’s cached answer', async () => {
    const first = await claim(A, 'acme');
    await claim(B, 'beta');
    hostCache.forgetSubdomainHost.mockClear();
    await revokeSubdomain(first.subdomain.id, STAFF, NOW);
    await blockSubdomainName('beta', 'abuse', STAFF, NOW);
    expect(hostCache.forgetSubdomainHost.mock.calls).toEqual([['acme'], ['beta']]);
  });

  it('drops an erased org’s names', async () => {
    const db = store.current as Parameters<typeof holdNamesOfErasedOrg>[0];
    await holdNamesOfErasedOrg(db, A, ['acme', 'beta'], NOW);
    expect(hostCache.forgetSubdomainHost.mock.calls).toEqual([['acme'], ['beta']]);
  });
});
