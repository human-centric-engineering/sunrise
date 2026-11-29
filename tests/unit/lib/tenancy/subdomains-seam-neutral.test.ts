/**
 * Tests: the subdomain name-check seam is behaviour-neutral when empty
 * (§140 t-1136, `platform.seam-design`)
 *
 * The same run of claims, releases and refusals is made twice: once through
 * the real registry with nothing registered, and once with the name check
 * taken out of the claim altogether (the seam absent: `runSubdomainNameChecks`
 * replaced by a constant `allow` that reads no registry). Every outcome and
 * every row written must match. A default that held, refused or slowed a
 * name would make the two runs differ.
 */
import { describe, expect, it, vi } from 'vitest';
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
vi.mock('@/lib/tenancy/subdomain-notices', () => ({ emailOwnersPrimaryRemoved: vi.fn() }));

const A = 'cmorg0000000000000000orga';
const B = 'cmorg0000000000000000orgb';
const ACTOR = { userId: 'cmuser00000000000000actor' };
const NOW = new Date('2026-12-01T12:00:00.000Z');

type Subdomains = typeof import('@/lib/tenancy/subdomains');

/** The run, against a fresh store, through the given module. */
async function scenario(mod: Subdomains) {
  const created = createSubdomainStore();
  store.current = created.prisma;
  created.rows.orgs.push(orgRow(A, { subdomainsLimit: 3 }), orgRow(B));
  const outcome = async (fn: () => Promise<unknown>) => {
    try {
      const value = await fn();
      return { ok: true, value: JSON.parse(JSON.stringify(value)) as unknown };
    } catch (err) {
      const e = err as { code?: string; details?: unknown };
      return { ok: false, code: e.code, details: e.details };
    }
  };
  const strip = (value: unknown): unknown =>
    JSON.parse(JSON.stringify(value), (key, v: unknown) =>
      // Ids and the store's own wall-clock stamps differ run to run.
      ['id', 'subdomainId', 'createdAt', 'updatedAt'].includes(key) ? undefined : v
    );

  const results = [
    await outcome(() => mod.claimSubdomain(A, 'acme', ACTOR, NOW)),
    await outcome(() => mod.claimSubdomain(A, 'acme-two', ACTOR, NOW)),
    await outcome(() => mod.claimSubdomain(B, 'acme', ACTOR, NOW)),
    await outcome(() => mod.claimSubdomain(B, 'globex', ACTOR, NOW)),
    await outcome(() => mod.claimSubdomain(B, 'second', ACTOR, NOW)),
    await outcome(() => mod.claimSubdomain(A, 'admin', ACTOR, NOW)),
    await outcome(() => mod.claimSubdomain(A, 'x', ACTOR, NOW)),
  ];
  const two = created.rows.subdomains.find((r) => r.name === 'acme-two');
  results.push(await outcome(() => mod.releaseSubdomain(A, String(two?.id), ACTOR, NOW)));
  results.push(await outcome(() => mod.claimSubdomain(B, 'acme-two', ACTOR, NOW)));
  results.push(await outcome(() => mod.claimSubdomain(A, 'acme-two', ACTOR, NOW)));
  return {
    results: strip(results),
    rows: strip({ subdomains: created.rows.subdomains, holds: created.rows.holds }),
  };
}

describe('the subdomain name-check seam', () => {
  it('changes nothing about a claim when nothing is registered', async () => {
    vi.resetModules();
    const names = await import('@/lib/tenancy/subdomain-names');
    names.__resetSubdomainNamesForTests();
    expect(names.registeredSubdomainNameCheckCount()).toBe(0);
    const withEmptySeam = await scenario(await import('@/lib/tenancy/subdomains'));

    vi.resetModules();
    vi.doMock('@/lib/tenancy/subdomain-names', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@/lib/tenancy/subdomain-names')>()),
      runSubdomainNameChecks: async () => 'allow' as const,
    }));
    const withoutSeam = await scenario(await import('@/lib/tenancy/subdomains'));
    vi.doUnmock('@/lib/tenancy/subdomain-names');

    expect(withEmptySeam).toEqual(withoutSeam);
    // And the run did something: it is not two empty answers agreeing.
    expect(withEmptySeam.results).toEqual([
      expect.objectContaining({ ok: true }),
      expect.objectContaining({ ok: true }),
      expect.objectContaining({ ok: false, details: { reason: 'taken' } }),
      expect.objectContaining({ ok: true }),
      expect.objectContaining({ ok: false, code: 'SUBDOMAIN_LIMIT_REACHED' }),
      expect.objectContaining({ ok: false, details: { reason: 'not_allowed' } }),
      expect.objectContaining({ ok: false, details: { reason: 'not_allowed' } }),
      expect.objectContaining({ ok: true }),
      expect.objectContaining({ ok: false, details: { reason: 'not_available_yet' } }),
      expect.objectContaining({ ok: true, value: expect.objectContaining({ reclaimed: true }) }),
    ]);
  });
});
