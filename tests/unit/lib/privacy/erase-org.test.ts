/**
 * Tests: lib/privacy/erase-org.ts (§106 t-672)
 *
 * The three things the transaction must do, in order, and the two it must
 * refuse. The cascade (memberships, credentials) is the schema's and is
 * proven by `smoke:tenancy`; here the org delete is asserted and the user
 * table is asserted UNTOUCHED — that is ruling a, and a delete on it would
 * be the accident the docblock rules out.
 *
 * And the storage sweep (§109 t-736): the org's prefix is deleted only after
 * the transaction commits, and a sweep failure is reported, never thrown.
 *
 * And the payment provider (§139 t-1094): the org's subscriptions are
 * cancelled before the transaction opens, and a refusal deletes nothing.
 * What the cancellation itself does is `tests/unit/lib/billing/erase.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';

const tx = vi.hoisted(() => ({
  org: { findUnique: vi.fn(), delete: vi.fn() },
  verification: { deleteMany: vi.fn() },
  session: { updateMany: vi.fn() },
  user: { delete: vi.fn(), deleteMany: vi.fn() },
  orgMembership: { deleteMany: vi.fn() },
  aiAdminAuditLog: { updateMany: vi.fn(), deleteMany: vi.fn(), create: vi.fn() },
  orgSubdomainHold: { updateMany: vi.fn(), upsert: vi.fn() },
}));
const db = vi.hoisted(() => ({
  $transaction: vi.fn(),
  org: { findUnique: vi.fn() },
  user: { findUnique: vi.fn() },
  orgSubdomain: { findMany: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: db }));

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/logging', () => ({ logger: mockLogger }));

const storage = vi.hoisted(() => ({
  deletePrefix: vi.fn(),
  getStorageClient: vi.fn(),
}));
vi.mock('@/lib/storage/client', () => ({ getStorageClient: storage.getStorageClient }));

const billing = vi.hoisted(() => ({ cancelOrgSubscriptionsAtProvider: vi.fn() }));
vi.mock('@/lib/billing/erase', () => billing);

// The balance the audit row records (§144 t-1216); its own reads are tested
// in tests/unit/lib/billing/balance/erasure.test.ts.
const balance = vi.hoisted(() => ({ balanceAtErasure: vi.fn() }));
vi.mock('@/lib/billing/balance/erasure', () => balance);

// The host cache (§140 t-1138): an erased org's names are dropped after the commit.
const hostCache = vi.hoisted(() => ({ forgetSubdomainHost: vi.fn() }));
vi.mock('@/lib/tenancy/host-routing', () => hostCache);

import { eraseOrg, sweepErasedOrgStorage } from '@/lib/privacy/erase-org';
import { OrgLifecycleError } from '@/lib/tenancy/lifecycle';

const ORG = 'cmorg000000000000000other';
const ADMIN = 'cmjbv4i3x00003wsloputgwul';
const USER_ACTOR = { kind: 'user', userId: ADMIN, clientIp: '203.0.113.7' } as const;

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation((fn: (client: typeof tx) => Promise<unknown>) => fn(tx));
  tx.org.findUnique.mockResolvedValue({ id: ORG, name: 'Acme', _count: { memberships: 3 } });
  tx.verification.deleteMany.mockResolvedValue({ count: 2 });
  tx.session.updateMany.mockResolvedValue({ count: 4 });
  tx.org.delete.mockResolvedValue({ id: ORG });
  tx.aiAdminAuditLog.create.mockResolvedValue({});
  storage.getStorageClient.mockReturnValue({ deletePrefix: storage.deletePrefix });
  storage.deletePrefix.mockResolvedValue({ success: true, key: `orgs/${ORG}/` });
  db.org.findUnique.mockResolvedValue({ id: ORG });
  db.user.findUnique.mockResolvedValue({ id: ADMIN });
  billing.cancelOrgSubscriptionsAtProvider.mockResolvedValue(null);
  balance.balanceAtErasure.mockResolvedValue(null);
  db.orgSubdomain.findMany.mockResolvedValue([]);
  tx.orgSubdomainHold.updateMany.mockResolvedValue({ count: 0 });
  tx.orgSubdomainHold.upsert.mockResolvedValue({});
});

describe('eraseOrg', () => {
  describe('the org.erase audit row (t-1202, #1368)', () => {
    it('writes one row inside the transaction for a user, naming them, the org and what went', async () => {
      billing.cancelOrgSubscriptionsAtProvider.mockResolvedValue({
        provider: 'stripe',
        cancelled: ['sub_1'],
      });

      await eraseOrg({ orgId: ORG, actor: USER_ACTOR });

      expect(tx.aiAdminAuditLog.create).toHaveBeenCalledTimes(1);
      expect(tx.aiAdminAuditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: ADMIN,
          action: 'org.erase',
          entityType: 'org',
          entityId: ORG,
          entityName: 'Acme',
          actingOrgId: ORG,
          clientIp: '203.0.113.7',
          metadata: {
            members: 3,
            pendingInvitations: 2,
            sessionsCleared: 4,
            subscriptionsCancelled: 1,
          },
        }),
      });
      // Written through the transaction's client, before the org row goes, so
      // a support grant the delete cascades away nulls the stamp instead of
      // failing the insert.
      expect(tx.aiAdminAuditLog.create.mock.invocationCallOrder[0]).toBeLessThan(
        tx.org.delete.mock.invocationCallOrder[0]
      );
    });

    it('records what the org’s prepaid balance held, which the erasure does not refund (§144 t-1216)', async () => {
      const held = {
        balanceMicros: '1250000',
        unspentLots: 2,
        unspentValueMinor: { gbp: '450' },
      };
      balance.balanceAtErasure.mockResolvedValue(held);

      await eraseOrg({ orgId: ORG, actor: USER_ACTOR });

      expect(balance.balanceAtErasure).toHaveBeenCalledWith(ORG);
      const { data } = tx.aiAdminAuditLog.create.mock.calls[0][0] as {
        data: { metadata: Record<string, unknown> };
      };
      expect(data.metadata.balance).toEqual(held);
      // Read before the transaction opens, as the org, not inside the admin's scope.
      expect(balance.balanceAtErasure.mock.invocationCallOrder[0]).toBeLessThan(
        db.$transaction.mock.invocationCallOrder[0]
      );
    });

    it('records a system job with no user id, and its name in the metadata and the log', async () => {
      await eraseOrg({ orgId: ORG, actor: { kind: 'system', name: 'app.org-stage-job' } });

      const { data } = tx.aiAdminAuditLog.create.mock.calls[0][0] as {
        data: { userId: unknown; clientIp: unknown; metadata: Record<string, unknown> };
      };
      expect(data.userId).toBeNull();
      expect(data.clientIp).toBeNull();
      expect(data.metadata.systemActor).toBe('app.org-stage-job');
      expect(mockLogger.info).toHaveBeenCalledWith(
        'Org erased',
        expect.objectContaining({ orgId: ORG, systemActor: 'app.org-stage-job' })
      );
    });

    it('refuses a system actor with no name, before anything is touched', async () => {
      await expect(eraseOrg({ orgId: ORG, actor: { kind: 'system', name: '  ' } })).rejects.toThrow(
        'a system actor needs a name'
      );
      expect(billing.cancelOrgSubscriptionsAtProvider).not.toHaveBeenCalled();
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('refuses a user actor that is not a user before the provider is asked to cancel anything', async () => {
      db.user.findUnique.mockResolvedValue(null);

      await expect(
        eraseOrg({ orgId: ORG, actor: { kind: 'user', userId: 'system:cron' } })
      ).rejects.toThrow('the acting user does not exist');
      expect(db.user.findUnique).toHaveBeenCalledWith({
        where: { id: 'system:cron' },
        select: { id: true },
      });
      expect(billing.cancelOrgSubscriptionsAtProvider).not.toHaveBeenCalled();
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('does not look a system actor up as a user', async () => {
      await eraseOrg({ orgId: ORG, actor: { kind: 'system', name: 'app.org-stage-job' } });
      expect(db.user.findUnique).not.toHaveBeenCalled();
    });

    it('writes no row when the erasure is refused', async () => {
      await expect(eraseOrg({ orgId: INSTALL_ORG_ID, actor: USER_ACTOR })).rejects.toThrow();
      db.org.findUnique.mockResolvedValueOnce(null);
      await expect(eraseOrg({ orgId: ORG, actor: USER_ACTOR })).rejects.toThrow();

      expect(tx.aiAdminAuditLog.create).not.toHaveBeenCalled();
    });

    it('writes the row through the transaction, so a delete that fails takes the row with it', async () => {
      tx.org.delete.mockRejectedValueOnce(new Error('FK'));

      await expect(eraseOrg({ orgId: ORG, actor: USER_ACTOR })).rejects.toThrow('FK');

      // Only the transaction's client has the audit table here: a row written
      // outside it would have thrown on `prisma.aiAdminAuditLog`. The write in
      // the transaction is rolled back with it (smoke:tenancy proves the row
      // lands on a real database when the erasure commits).
      expect(tx.aiAdminAuditLog.create).toHaveBeenCalledTimes(1);
      expect(db).not.toHaveProperty('aiAdminAuditLog');
    });
  });

  it('drops the erased org’s names from the host cache once the erasure commits (§140 t-1138)', async () => {
    db.orgSubdomain.findMany.mockResolvedValue([{ name: 'acme' }, { name: 'acme-two' }]);
    hostCache.forgetSubdomainHost.mockClear();

    await eraseOrg({ orgId: ORG, actor: USER_ACTOR });

    expect(hostCache.forgetSubdomainHost.mock.calls).toEqual([['acme'], ['acme-two']]);
  });

  it('keeps the names cached when the erasure fails, since nothing changed', async () => {
    db.orgSubdomain.findMany.mockResolvedValue([{ name: 'acme' }]);
    tx.org.delete.mockRejectedValueOnce(new Error('FK'));
    hostCache.forgetSubdomainHost.mockClear();

    await expect(eraseOrg({ orgId: ORG, actor: USER_ACTOR })).rejects.toThrow('FK');

    expect(hostCache.forgetSubdomainHost).not.toHaveBeenCalled();
  });

  it('holds each live subdomain with no org id, and clears the org id from its holds, before the org goes (§140)', async () => {
    db.orgSubdomain.findMany.mockResolvedValue([{ name: 'acme' }, { name: 'acme-two' }]);
    tx.orgSubdomainHold.updateMany.mockResolvedValue({ count: 1 });

    await eraseOrg({ orgId: ORG, actor: USER_ACTOR });

    expect(db.orgSubdomain.findMany).toHaveBeenCalledWith({
      where: { orgId: ORG, status: 'LIVE' },
      select: { name: true },
    });
    expect(tx.orgSubdomainHold.updateMany).toHaveBeenCalledWith({
      where: { orgId: ORG },
      data: { orgId: null },
    });
    const held = tx.orgSubdomainHold.upsert.mock.calls.map(([args]) => args);
    expect(held.map((a) => a.where.name)).toEqual(['acme', 'acme-two']);
    for (const args of held) {
      expect(args.create).toMatchObject({ orgId: null, revoked: false });
      expect(args.update).toMatchObject({ orgId: null, revoked: false });
      const days = (args.create.heldUntil.getTime() - Date.now()) / (24 * 60 * 60 * 1000);
      expect(days).toBeGreaterThan(89.9);
      expect(days).toBeLessThanOrEqual(90);
    }
    // Inside the transaction, before the cascade takes the subdomain rows.
    expect(tx.orgSubdomainHold.upsert.mock.invocationCallOrder[1]).toBeLessThan(
      tx.org.delete.mock.invocationCallOrder[0]
    );
  });

  it('deletes the pending invitations, clears the session pointer, deletes the org — in one transaction', async () => {
    const result = await eraseOrg({ orgId: ORG, actor: USER_ACTOR });

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.verification.deleteMany).toHaveBeenCalledWith({
      where: {
        identifier: { startsWith: 'invitation:' },
        metadata: { path: ['orgId'], equals: ORG },
      },
    });
    expect(tx.session.updateMany).toHaveBeenCalledWith({
      where: { activeOrgId: ORG },
      data: { activeOrgId: null },
    });
    expect(tx.org.delete).toHaveBeenCalledWith({ where: { id: ORG } });

    // Order: the pointer is cleared before the row it names goes.
    const order = [
      tx.verification.deleteMany.mock.invocationCallOrder[0],
      tx.session.updateMany.mock.invocationCallOrder[0],
      tx.org.delete.mock.invocationCallOrder[0],
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));

    expect(result).toEqual({
      erasedAt: expect.any(Date),
      members: 3,
      pendingInvitations: 2,
      sessionsCleared: 4,
      storageSwept: true,
      subscriptionsCancelled: 0,
    });
  });

  it('cancels the org’s subscriptions at the provider before the transaction opens', async () => {
    billing.cancelOrgSubscriptionsAtProvider.mockResolvedValue({
      provider: 'stripe',
      customers: ['cus_1'],
      cancelled: ['sub_1', 'sub_2'],
    });

    const result = await eraseOrg({ orgId: ORG, actor: USER_ACTOR });

    expect(billing.cancelOrgSubscriptionsAtProvider).toHaveBeenCalledWith(ORG);
    expect(billing.cancelOrgSubscriptionsAtProvider.mock.invocationCallOrder[0]).toBeLessThan(
      db.$transaction.mock.invocationCallOrder[0]
    );
    expect(result.subscriptionsCancelled).toBe(2);
    expect(mockLogger.info).toHaveBeenCalledWith(
      'Org erased',
      expect.objectContaining({ subscriptionsCancelledRefs: ['sub_1', 'sub_2'] })
    );
  });

  it('says loudly when the delete fails after subscriptions were cancelled', async () => {
    billing.cancelOrgSubscriptionsAtProvider.mockResolvedValue({
      provider: 'stripe',
      customers: ['cus_1'],
      cancelled: ['sub_1'],
    });
    tx.org.delete.mockRejectedValue(new Error('FK'));

    await expect(eraseOrg({ orgId: ORG, actor: USER_ACTOR })).rejects.toThrow('FK');

    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('after its subscriptions were cancelled'),
      expect.any(Error),
      expect.objectContaining({ orgId: ORG, cancelled: ['sub_1'] })
    );
  });

  it('deletes nothing when the provider refuses a cancellation', async () => {
    billing.cancelOrgSubscriptionsAtProvider.mockRejectedValue(new Error('Stripe is down'));

    await expect(eraseOrg({ orgId: ORG, actor: USER_ACTOR })).rejects.toThrow('Stripe is down');

    expect(db.$transaction).not.toHaveBeenCalled();
    expect(tx.org.delete).not.toHaveBeenCalled();
    expect(storage.deletePrefix).not.toHaveBeenCalled();
  });

  it('keeps the org on the admin audit rows made in it (t-1005)', async () => {
    await eraseOrg({ orgId: ORG, actor: USER_ACTOR });

    // The vendor's log is a system model: the erasure writes nothing to it…
    expect(tx.org.delete).toHaveBeenCalledTimes(1);
    expect(tx.aiAdminAuditLog.updateMany).not.toHaveBeenCalled();
    expect(tx.aiAdminAuditLog.deleteMany).not.toHaveBeenCalled();

    // …and the schema cannot do it behind the code's back: `actingOrgId`
    // carries no relation, so the org delete neither cascades to the rows nor
    // nulls the column.
    const schema = readFileSync(
      join(process.cwd(), 'prisma/schema/orchestration-ops.prisma'),
      'utf8'
    );
    const model = schema.slice(schema.indexOf('model AiAdminAuditLog {'));
    const block = model.slice(0, model.indexOf('\n}'));
    expect(block).toMatch(/^\s*actingOrgId\s+String\?\s*$/m);
    expect(block).not.toMatch(/fields:\s*\[[^\]]*actingOrgId/);
  });

  it("deletes the org's storage prefix only after the transaction has committed", async () => {
    let committed = false;
    db.$transaction.mockImplementation(async (fn: (client: typeof tx) => Promise<unknown>) => {
      const out = await fn(tx);
      committed = true;
      return out;
    });
    let committedAtSweep: boolean | undefined;
    storage.deletePrefix.mockImplementation(() => {
      committedAtSweep = committed;
      return Promise.resolve({ success: true, key: `orgs/${ORG}/` });
    });

    await eraseOrg({ orgId: ORG, actor: USER_ACTOR });

    expect(storage.deletePrefix).toHaveBeenCalledTimes(1);
    expect(storage.deletePrefix).toHaveBeenCalledWith(`orgs/${ORG}/`);
    expect(committedAtSweep).toBe(true);
  });

  it("sweeps through the org's own storage client, not the unbound one", async () => {
    await eraseOrg({ orgId: ORG, actor: USER_ACTOR });

    expect(storage.getStorageClient).toHaveBeenCalledTimes(1);
    expect(storage.getStorageClient).toHaveBeenCalledWith({ orgId: ORG });
  });

  it('does not touch storage when the transaction fails', async () => {
    tx.org.delete.mockRejectedValue(new Error('FK'));
    await expect(eraseOrg({ orgId: ORG, actor: USER_ACTOR })).rejects.toThrow('FK');
    expect(storage.deletePrefix).not.toHaveBeenCalled();
  });

  it('reports storageSwept false, and still resolves, when the provider reports failure', async () => {
    storage.deletePrefix.mockResolvedValue({ success: false, key: `orgs/${ORG}/` });
    const result = await eraseOrg({ orgId: ORG, actor: USER_ACTOR });
    expect(result.storageSwept).toBe(false);
    expect(tx.org.delete).toHaveBeenCalled();
  });

  it('reports storageSwept false and logs, rather than throwing, when the sweep throws', async () => {
    storage.deletePrefix.mockRejectedValue(new Error('bucket unreachable'));
    const result = await eraseOrg({ orgId: ORG, actor: USER_ACTOR });
    expect(result.storageSwept).toBe(false);
    expect(mockLogger.error).toHaveBeenCalledWith(
      'Org erased, but deleting its storage prefix failed',
      expect.any(Error),
      { orgId: ORG }
    );
  });

  it('reports storageSwept false, rather than throwing after the commit, when the provider cannot even be built', async () => {
    storage.getStorageClient.mockImplementation(() => {
      throw new Error('bad storage config');
    });
    const result = await eraseOrg({ orgId: ORG, actor: USER_ACTOR });
    expect(result.storageSwept).toBe(false);
    expect(tx.org.delete).toHaveBeenCalled();
    expect(mockLogger.error).toHaveBeenCalledWith(
      'Org erased, but deleting its storage prefix failed',
      expect.any(Error),
      { orgId: ORG }
    );
  });

  it('reports storageSwept null and makes no storage call when storage is not configured', async () => {
    storage.getStorageClient.mockReturnValue(null);
    const result = await eraseOrg({ orgId: ORG, actor: USER_ACTOR });
    expect(result.storageSwept).toBeNull();
    expect(storage.deletePrefix).not.toHaveBeenCalled();
  });

  it('never deletes a user (ruling a)', async () => {
    await eraseOrg({ orgId: ORG, actor: USER_ACTOR });
    expect(tx.user.delete).not.toHaveBeenCalled();
    expect(tx.user.deleteMany).not.toHaveBeenCalled();
    // Memberships are the cascade's, not an explicit delete here.
    expect(tx.orgMembership.deleteMany).not.toHaveBeenCalled();
  });

  it('refuses the install org before opening a transaction (ruling b)', async () => {
    await expect(eraseOrg({ orgId: INSTALL_ORG_ID, actor: USER_ACTOR })).rejects.toMatchObject({
      code: 'INSTALL_ORG_IMMUTABLE',
      status: 400,
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('is a 404 for an org that does not exist, and never reaches the provider', async () => {
    db.org.findUnique.mockResolvedValue(null);
    const error = await eraseOrg({ orgId: ORG, actor: USER_ACTOR }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OrgLifecycleError);
    expect((error as OrgLifecycleError).code).toBe('ORG_NOT_FOUND');
    expect(billing.cancelOrgSubscriptionsAtProvider).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('is a 404, and writes nothing, for an org deleted after the first read', async () => {
    tx.org.findUnique.mockResolvedValue(null);
    const error = await eraseOrg({ orgId: ORG, actor: USER_ACTOR }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OrgLifecycleError);
    expect((error as OrgLifecycleError).code).toBe('ORG_NOT_FOUND');
    expect(tx.verification.deleteMany).not.toHaveBeenCalled();
    expect(tx.org.delete).not.toHaveBeenCalled();
  });

  it('propagates a failure inside the transaction so nothing is half-erased', async () => {
    tx.org.delete.mockRejectedValue(new Error('FK'));
    await expect(eraseOrg({ orgId: ORG, actor: USER_ACTOR })).rejects.toThrow('FK');
    expect(mockLogger.info).not.toHaveBeenCalledWith('Org erased', expect.anything());
  });

  it('logs the actor and the counts', async () => {
    await eraseOrg({ orgId: ORG, actor: USER_ACTOR });
    expect(mockLogger.info).toHaveBeenCalledWith('Org erased', {
      orgId: ORG,
      actorUserId: ADMIN,
      members: 3,
      pendingInvitations: 2,
      sessionsCleared: 4,
      storageSwept: true,
      subscriptionsCancelledRefs: [],
    });
  });
});

describe('sweepErasedOrgStorage', () => {
  beforeEach(() => {
    db.org.findUnique.mockResolvedValue(null);
  });

  it('refuses, and touches no storage, while the org row still exists', async () => {
    db.org.findUnique.mockResolvedValue({ id: ORG });

    await expect(sweepErasedOrgStorage(ORG)).rejects.toThrow(/still exists/);

    expect(db.org.findUnique).toHaveBeenCalledWith({ where: { id: ORG }, select: { id: true } });
    expect(storage.getStorageClient).not.toHaveBeenCalled();
    expect(storage.deletePrefix).not.toHaveBeenCalled();
  });

  it("deletes the erased org's prefix through that org's client and returns true", async () => {
    const result = await sweepErasedOrgStorage(ORG);

    expect(storage.getStorageClient).toHaveBeenCalledWith({ orgId: ORG });
    expect(storage.deletePrefix).toHaveBeenCalledTimes(1);
    expect(storage.deletePrefix).toHaveBeenCalledWith(`orgs/${ORG}/`);
    expect(result).toBe(true);
  });

  it('returns false when the provider reports the delete failed', async () => {
    storage.deletePrefix.mockResolvedValue({ success: false, key: `orgs/${ORG}/` });

    expect(await sweepErasedOrgStorage(ORG)).toBe(false);
  });

  it('returns null and deletes nothing when storage is not configured', async () => {
    storage.getStorageClient.mockReturnValue(null);

    expect(await sweepErasedOrgStorage(ORG)).toBeNull();
    expect(storage.deletePrefix).not.toHaveBeenCalled();
  });

  it('logs the verdict', async () => {
    await sweepErasedOrgStorage(ORG);

    expect(mockLogger.info).toHaveBeenCalledWith('Erased org storage swept again', {
      orgId: ORG,
      storageSwept: true,
    });
  });
});
