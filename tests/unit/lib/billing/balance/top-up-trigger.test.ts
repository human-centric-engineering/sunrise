/**
 * Automatic top-up's trigger (§144 t-1218): a movement that lowers the
 * balance marks the account (`topUpDueAt`) in its own statement after the
 * debit commits, and charges nothing; a movement that raises it marks
 * nothing; a failed mark never fails the debit.
 *
 * @see lib/billing/balance/ledger.ts — `markTopUpDue`
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeLedgerDb, type FakeLedgerDb } from '@/tests/helpers/fake-billing-ledger';

const fake = vi.hoisted(() => ({ db: null as FakeLedgerDb | null }));

vi.mock('@/lib/db/client', () => ({
  get prisma() {
    return fake.db?.client;
  },
}));
vi.mock('@/lib/tenancy/context', () => ({
  runAsOrg: (_orgId: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { markTopUpDue, withAccountLock } from '@/lib/billing/balance/ledger';
import { logger } from '@/lib/logging';

const ORG = 'org_trigger';
const NOW = new Date('2026-12-07T12:00:00Z');
const M = 1_000_000n;
/** What Prisma's field reference stands for: the account's own threshold column. */
const THRESHOLD_FIELD = { field: 'topUpThresholdMicros' };

const mark = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  fake.db = createFakeLedgerDb({ orgs: [ORG] });
  const accounts = fake.db.client.orgBillingAccount as Record<string, unknown>;
  accounts.fields = { topUpThresholdMicros: THRESHOLD_FIELD };
  // The fake's own updateMany serves the ledger; the mark is told apart by its data.
  const ledgerUpdate = accounts.updateMany as (args: unknown) => Promise<{ count: number }>;
  mark.mockResolvedValue({ count: 1 });
  accounts.updateMany = (args: { data: Record<string, unknown> }) =>
    'topUpDueAt' in args.data ? mark(args) : ledgerUpdate(args);
});

/** The exact statement the trigger makes. */
const MARK = {
  where: {
    orgId: ORG,
    topUpEnabled: true,
    topUpPausedAt: null,
    topUpDueAt: null,
    balanceMicros: { lt: THRESHOLD_FIELD },
  },
  data: { topUpDueAt: NOW },
};

describe('markTopUpDue', () => {
  it('marks an account that is on, not paused, not marked, and below its own threshold', async () => {
    expect(await markTopUpDue(ORG, NOW)).toBe(true);
    expect(mark).toHaveBeenCalledWith(MARK);
  });

  it('answers false when nothing matched (off, paused, already marked, or above the threshold)', async () => {
    mark.mockResolvedValueOnce({ count: 0 });
    expect(await markTopUpDue(ORG, NOW)).toBe(false);
  });

  it('logs a failure and answers false, never throwing into the debit', async () => {
    mark.mockRejectedValueOnce(new Error('db down'));
    expect(await markTopUpDue(ORG, NOW)).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      'billing: marking an account due a top-up failed; the job will find it',
      { orgId: ORG, error: 'db down' }
    );
  });
});

describe('withAccountLock and the trigger', () => {
  it('a debit marks the account after it commits, and charges nothing', async () => {
    await withAccountLock(
      ORG,
      (ledger) => ledger.credit('GRANT', 'GRANT', 10n * M, { expiresAt: null }, {}),
      NOW
    );
    expect(mark).not.toHaveBeenCalled();

    await withAccountLock(ORG, (ledger) => ledger.draw('USAGE', 8n * M, {}), NOW);

    expect(mark).toHaveBeenCalledTimes(1);
    expect(mark).toHaveBeenCalledWith(MARK);
    expect(fake.db?.accounts.get(ORG)?.balanceMicros).toBe(2n * M);
  });

  it('a movement that moves nothing marks nothing', async () => {
    await withAccountLock(ORG, () => Promise.resolve(null), NOW);
    expect(mark).not.toHaveBeenCalled();
  });

  it('a failed mark does not fail the debit', async () => {
    await withAccountLock(
      ORG,
      (ledger) => ledger.credit('GRANT', 'GRANT', 10n * M, { expiresAt: null }, {}),
      NOW
    );
    mark.mockRejectedValueOnce(new Error('db down'));

    const written = await withAccountLock(ORG, (ledger) => ledger.draw('USAGE', 3n * M, {}), NOW);

    expect(written).toHaveLength(1);
    expect(fake.db?.accounts.get(ORG)?.balanceMicros).toBe(7n * M);
  });
});
