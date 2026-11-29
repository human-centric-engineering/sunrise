/**
 * Subdomain claims smoke script (`lib/tenancy/subdomains.ts`, §140 t-1136)
 *
 * Proves the two things a mocked test cannot, against the real database:
 *
 * 1. **Two orgs claiming one name at the same moment: exactly one wins.** The
 *    unique index on `org_subdomain.name` decides it, whatever either
 *    transaction read; the loser is told "taken", never a 500.
 * 2. **The `subdomains` meter is exact.** One org at its limit of one,
 *    claiming two names at the same moment, gets exactly one: the count and
 *    the insert are one SERIALIZABLE transaction, retried on a conflict.
 *
 * Each race is run several times, since one run can be ordered by luck.
 * Nothing is stubbed: a claim sends no email and calls no provider.
 *
 * Skips cleanly (exit 0) when no database is reachable, or when the database
 * has no user to record as the claimer. Self-cleaning: every org it creates
 * has a `smoke-test-subdomains-` slug and every name a `smoke-sub-` prefix,
 * swept at the start and on every exit path; erasing nothing else.
 *
 * Run with:
 *   npm run smoke:subdomains
 *   npx tsx --env-file=.env.local scripts/smoke/subdomain-claims.ts
 */

import { prisma } from '@/lib/db/client';
import { isMultiTenant, runAsOrg } from '@/lib/tenancy/context';
import { claimSubdomain, SubdomainError } from '@/lib/tenancy/subdomains';

const ORG_PREFIX = 'smoke-test-subdomains-';
const NAME_PREFIX = 'smoke-sub-';
const ROUNDS = 5;

async function sweep(): Promise<void> {
  await prisma.orgSubdomainHold.deleteMany({ where: { name: { startsWith: NAME_PREFIX } } });
  // Subdomains cascade with their org.
  await prisma.org.deleteMany({ where: { slug: { startsWith: ORG_PREFIX } } });
}

/** Claim as the org, inside its own scope as the route's guard would enter it. */
function claimAs(orgId: string, name: string, userId: string) {
  const run = () => claimSubdomain(orgId, name, { userId });
  return isMultiTenant() ? runAsOrg(orgId, run, { source: 'job' }) : run();
}

function outcome(result: PromiseSettledResult<unknown>): string {
  if (result.status === 'fulfilled') return 'won';
  const err: unknown = result.reason;
  if (err instanceof SubdomainError) {
    const reason = (err.details as { reason?: string } | undefined)?.reason;
    return `${err.code}${reason ? `:${reason}` : ''}`;
  }
  return `ERROR ${err instanceof Error ? err.message : String(err)}`;
}

async function main(): Promise<void> {
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch {
    console.log('⏭  No database reachable. Skipping.');
    return;
  }
  const user = await prisma.user.findFirst({ select: { id: true } });
  if (!user) {
    console.log('⏭  No user rows to record as the claimer. Skipping.');
    return;
  }

  await sweep();
  const stamp = Date.now().toString(36);
  let failures = 0;
  try {
    const orgA = await prisma.org.create({
      data: {
        slug: `${ORG_PREFIX}a-${stamp}`,
        name: 'Smoke subdomains A',
        settings: { quotas: { meters: { subdomains: ROUNDS + 1 } } },
      },
    });
    const orgB = await prisma.org.create({
      data: {
        slug: `${ORG_PREFIX}b-${stamp}`,
        name: 'Smoke subdomains B',
        settings: { quotas: { meters: { subdomains: ROUNDS + 1 } } },
      },
    });
    // No limit set: the default of one applies.
    const orgC = await prisma.org.create({
      data: { slug: `${ORG_PREFIX}c-${stamp}`, name: 'Smoke subdomains C' },
    });

    console.log('1. Two orgs claim one name at the same moment');
    for (let round = 0; round < ROUNDS; round++) {
      const name = `${NAME_PREFIX}${stamp}-r${round}`;
      const results = await Promise.allSettled([
        claimAs(orgA.id, name, user.id),
        claimAs(orgB.id, name, user.id),
      ]);
      const outcomes = results.map(outcome).sort();
      const rows = await prisma.orgSubdomain.count({ where: { name } });
      const ok =
        rows === 1 && outcomes[0] === 'SUBDOMAIN_UNAVAILABLE:taken' && outcomes[1] === 'won';
      console.log(`   ${ok ? '✓' : '✗'} round ${round}: ${outcomes.join(', ')}; rows ${rows}`);
      if (!ok) failures++;
    }

    console.log('2. One org at its limit of one claims two names at the same moment');
    for (let round = 0; round < ROUNDS; round++) {
      await prisma.orgSubdomain.deleteMany({ where: { orgId: orgC.id } });
      const results = await Promise.allSettled([
        claimAs(orgC.id, `${NAME_PREFIX}${stamp}-c${round}-x`, user.id),
        claimAs(orgC.id, `${NAME_PREFIX}${stamp}-c${round}-y`, user.id),
      ]);
      const outcomes = results.map(outcome).sort();
      const rows = await prisma.orgSubdomain.count({ where: { orgId: orgC.id } });
      const primaries = await prisma.orgSubdomain.count({ where: { primaryOrgId: orgC.id } });
      // The loser is refused at the limit, or told to retry if every attempt
      // clashed; never a second row.
      const ok =
        rows === 1 &&
        primaries === 1 &&
        outcomes.filter((o) => o === 'won').length === 1 &&
        outcomes.every(
          (o) =>
            o === 'won' ||
            o === 'SUBDOMAIN_LIMIT_REACHED:meter_limit_reached' ||
            o === 'SUBDOMAIN_CONFLICT'
        );
      console.log(
        `   ${ok ? '✓' : '✗'} round ${round}: ${outcomes.join(', ')}; rows ${rows}, primaries ${primaries}`
      );
      if (!ok) failures++;
    }
  } finally {
    await sweep();
  }

  if (failures > 0) {
    console.error(`✗ ${failures} round(s) failed`);
    process.exit(1);
  }
  console.log('✓ Subdomain claims hold under concurrency');
}

main()
  .catch((err: unknown) => {
    console.error('✗ Smoke script crashed:', err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
