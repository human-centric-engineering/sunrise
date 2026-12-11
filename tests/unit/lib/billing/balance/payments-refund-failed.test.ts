/**
 * Unit Tests: `orgsWithFailedRefunds` (§144 t-1232), config health's
 * presence read: orgs holding a pack refund that failed at the provider and
 * that staff have not resolved, by id and name only.
 *
 * @see lib/billing/balance/payments.ts
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockFindMany = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db/client', () => ({ prisma: { billingPayment: { findMany: mockFindMany } } }));

const tenancy = vi.hoisted(() => ({ multi: true, systemReasons: [] as string[] }));
vi.mock('@/lib/tenancy/context', () => ({
  isMultiTenant: () => tenancy.multi,
  runAsSystem: (reason: string, fn: () => unknown) => {
    tenancy.systemReasons.push(reason);
    return fn();
  },
  runAsOrg: (_orgId: string, fn: () => unknown) => fn(),
}));
vi.mock('@/lib/billing/plans', () => ({ aiCharging: vi.fn() }));
vi.mock('@/lib/billing/price-book', () => ({ publishedPriceBookVersion: vi.fn() }));
vi.mock('@/lib/logging', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { orgsWithFailedRefunds } from '@/lib/billing/balance/payments';

beforeEach(() => {
  vi.clearAllMocks();
  tenancy.multi = true;
  tenancy.systemReasons = [];
});

describe('orgsWithFailedRefunds', () => {
  it('reads unresolved marks across orgs in the system scope, oldest first, by id and name only', async () => {
    mockFindMany.mockResolvedValue([
      { orgId: 'org_a', org: { name: 'Alpha' } },
      { orgId: 'org_b', org: { name: 'Beta' } },
      { orgId: 'org_a', org: { name: 'Alpha' } },
    ]);

    const found = await orgsWithFailedRefunds();

    expect(found).toEqual([
      { orgId: 'org_a', orgName: 'Alpha' },
      { orgId: 'org_b', orgName: 'Beta' },
    ]);
    expect(mockFindMany).toHaveBeenCalledWith({
      where: { refundFailedAt: { not: null }, orgId: { not: null } },
      orderBy: [{ refundFailedAt: 'asc' }, { id: 'asc' }],
      distinct: ['orgId'],
      take: 100,
      select: { orgId: true, org: { select: { name: true } } },
    });
    expect(tenancy.systemReasons).toHaveLength(1);
  });

  it('reads without the system scope in single-tenant mode, and is empty with no mark', async () => {
    tenancy.multi = false;
    mockFindMany.mockResolvedValue([]);

    expect(await orgsWithFailedRefunds()).toEqual([]);
    expect(tenancy.systemReasons).toHaveLength(0);
  });

  it('skips a detached row and stops at 100 orgs', async () => {
    mockFindMany.mockResolvedValue([
      { orgId: null, org: null },
      ...Array.from({ length: 120 }, (_, i) => ({ orgId: `org_${i}`, org: { name: `Org ${i}` } })),
    ]);

    const found = await orgsWithFailedRefunds();

    expect(found).toHaveLength(100);
    expect(found[0]).toEqual({ orgId: 'org_0', orgName: 'Org 0' });
  });
});
