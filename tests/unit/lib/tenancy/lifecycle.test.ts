/**
 * Tests: lib/tenancy/lifecycle.ts — the org write path and its rules (§106 t-672)
 *
 * Every rule the module states is a case here, each written so the WRONG
 * behaviour fails it: the last-OWNER guard is exercised on a populated org
 * (two members, one OWNER) and shown to pass once a second OWNER stands; the
 * install-org refusals are asserted to happen BEFORE any read or write; the
 * removal is shown to revoke only the sessions in that org.
 *
 * Prisma is a double at the delegate level; `$transaction` hands the same
 * double back as the transaction client, so what runs inside a transaction
 * is asserted on the same mocks. `revokeUserSessions` is mocked at the
 * module — its own test covers the filter.
 */
import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { INSTALL_ORG_ID, INSTALL_ORG_SLUG } from '@/lib/tenancy/constants';
import { DEFAULT_ORG_ROLE, ORG_ADMIN_ROLE, ORG_OWNER_ROLE } from '@/lib/tenancy/roles';
import { PLATFORM_ADMIN_ROLE, DEFAULT_USER_ROLE } from '@/lib/auth/roles';
import { uniqueViolationError } from '@/tests/helpers/prisma-errors';

const db = vi.hoisted(() => ({
  org: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
  orgMembership: {
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
    upsert: vi.fn(),
  },
  user: { findUnique: vi.fn(), update: vi.fn() },
  // A member's named-tier grant (t-1123).
  orgMembershipGrant: { deleteMany: vi.fn(), upsert: vi.fn() },
  $transaction: vi.fn(),
  // A healed signup record removes its org's awaiting-founder mark (t-1062).
  $executeRaw: vi.fn(),
  // A verified founder's signup orgs, released (t-1062).
  $queryRaw: vi.fn(),
}));
vi.mock('@/lib/db/client', () => ({ prisma: db }));

const mockRevoke = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/sessions', () => ({ revokeUserSessions: mockRevoke }));

vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const mockRefuseSeats = vi.hoisted(() => vi.fn());
vi.mock('@/lib/tenancy/meters', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tenancy/meters')>()),
  refuseOverSeatsLimit: mockRefuseSeats,
}));

const mockPendingFor = vi.hoisted(() => vi.fn());
vi.mock('@/lib/utils/invitation-token', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils/invitation-token')>()),
  pendingInvitationsFor: mockPendingFor,
}));

const mockReconcile = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orchestration/agents/reconcile-platform-agents', () => ({
  reconcilePlatformAgents: mockReconcile,
}));

// The seam's own behaviour is `org-created-hooks.test.ts`; here, only what
// createOrg() writes and when it dispatches.
const mockHookKeys = vi.hoisted(() => vi.fn((): string[] => []));
const mockRunHooks = vi.hoisted(() => vi.fn());
vi.mock('@/lib/tenancy/org-created-hooks', () => ({
  orgCreatedHookKeys: mockHookKeys,
  runOrgCreatedHooks: mockRunHooks,
}));

// The take-up's own rules are signup-plan.test.ts; here, when setup asks it.
const mockApplyFreePlan = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@/lib/billing/signup-plan', () => ({ applyFreeSignupPlan: mockApplyFreePlan }));

// The host cache (§140 t-1138): a status change drops the org's names.
const hostCache = vi.hoisted(() => ({
  forgetSubdomainHost: vi.fn(),
  liveSubdomainNamesOf: vi.fn(),
}));
vi.mock('@/lib/tenancy/host-routing', () => ({
  forgetSubdomainHost: hostCache.forgetSubdomainHost,
}));
vi.mock('@/lib/tenancy/subdomains', () => ({
  liveSubdomainNamesOf: hostCache.liveSubdomainNamesOf,
}));

import {
  addMember,
  changeMemberRole,
  checkInvitationInto,
  completeSignupOrg,
  completeFoundedSignupOrgs,
  createOrg,
  createSignupOrg,
  OrgLifecycleError,
  removeMember,
  resolveOrgResource,
  setMemberTiers,
  syncInstallMembershipRole,
  updateOrg,
  updateOrgReportingPrevious,
} from '@/lib/tenancy/lifecycle';
import { APIError } from '@/lib/api/errors';
import { logger } from '@/lib/logging';

const ORG = 'cmorg000000000000000other';
const OWNER = 'cmjbv4i3x00003wsloputgwul';
const OTHER = 'cmjbv4i3x00005wsloputgwuy';

const orgRow = (over: Partial<{ id: string; slug: string; status: string }> = {}) => ({
  id: ORG,
  slug: 'other',
  name: 'Other Org',
  status: 'ACTIVE',
  createdAt: new Date('2026-09-01'),
  updatedAt: new Date('2026-09-01'),
  ...over,
});

/** The standing the routes hand the lifecycle. */
const AS_PLATFORM = { platformAdmin: true, orgRole: null } as const;
const AS_OWNER = { platformAdmin: false, orgRole: ORG_OWNER_ROLE } as const;
const AS_ADMIN = { platformAdmin: false, orgRole: ORG_ADMIN_ROLE } as const;

const human = (id: string, role: string = DEFAULT_USER_ROLE) => ({
  id,
  email: `${id}@example.com`,
  role,
  accountType: 'HUMAN',
});

async function refusal(fn: () => Promise<unknown>): Promise<OrgLifecycleError> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof OrgLifecycleError) return error;
    throw error;
  }
  throw new Error('expected an OrgLifecycleError');
}

beforeEach(() => {
  vi.clearAllMocks();
  mockRefuseSeats.mockReset().mockResolvedValue(undefined);
  mockPendingFor.mockReset().mockResolvedValue({ readable: [], unreadable: 0 });
  mockReconcile.mockReset().mockResolvedValue({});
  mockHookKeys.mockReset().mockReturnValue([]);
  mockRunHooks.mockReset().mockResolvedValue({ succeeded: 0, failed: 0, dropped: 0 });
  // The transaction client IS the double, so writes inside are visible.
  db.$transaction.mockImplementation((fn: (tx: typeof db) => Promise<unknown>) => fn(db));
  mockRevoke.mockResolvedValue(0);
  db.$executeRaw.mockResolvedValue(0);
});

describe('OrgLifecycleError', () => {
  it('is an APIError carrying its code and status, so the guard maps it', () => {
    const error = new OrgLifecycleError('LAST_OWNER', 'no');
    expect(error).toBeInstanceOf(APIError);
    expect(error.code).toBe('LAST_OWNER');
    expect(error.status).toBe(400);
    expect(new OrgLifecycleError('ORG_NOT_FOUND', 'no').status).toBe(404);
    expect(new OrgLifecycleError('SLUG_TAKEN', 'no').status).toBe(409);
    expect(new OrgLifecycleError('ALREADY_MEMBER', 'no').status).toBe(409);
  });
});

describe('createOrg', () => {
  it('creates the org and names the founding OWNER in the same transaction', async () => {
    db.org.findUnique.mockResolvedValue(null); // slug free
    db.user.findUnique.mockResolvedValue(human(OWNER));
    db.org.create.mockResolvedValue(orgRow());

    const org = await createOrg({ slug: 'other', name: 'Other Org', ownerUserId: OWNER });

    expect(org.id).toBe(ORG);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.orgMembership.create).toHaveBeenCalledWith({
      data: { orgId: ORG, userId: OWNER, role: ORG_OWNER_ROLE },
    });
  });

  it('gives the committed org its platform agents', async () => {
    db.org.findUnique.mockResolvedValue(null);
    db.org.create.mockResolvedValue(orgRow());
    let committed = false;
    db.$transaction.mockImplementationOnce(async (fn: (tx: typeof db) => Promise<unknown>) => {
      const result = await fn(db);
      committed = true;
      return result;
    });
    mockReconcile.mockImplementation(async () => {
      // After the commit: the reconcile enters the org's own scope, and an
      // org still inside an open transaction is not visible to it.
      expect(committed).toBe(true);
      return {};
    });

    await createOrg({ slug: 'other', name: 'Other Org' });

    expect(mockReconcile).toHaveBeenCalledWith(ORG);
  });

  it('still creates the org when the reconcile fails, and says so', async () => {
    db.org.findUnique.mockResolvedValue(null);
    db.org.create.mockResolvedValue(orgRow());
    mockReconcile.mockRejectedValue(new Error('provider table locked'));

    const org = await createOrg({ slug: 'other', name: 'Other Org' });

    expect(org.id).toBe(ORG);
    expect(vi.mocked(logger.error)).toHaveBeenCalledWith(
      expect.stringMatching(/Platform agents not materialised/),
      { orgId: ORG, error: 'provider table locked' }
    );
  });

  it('with no org-created hook registered, writes only the org and its onboarding mark, and dispatches nothing', async () => {
    db.org.findUnique.mockResolvedValue(null);
    db.org.create.mockResolvedValue(orgRow());
    mockHookKeys.mockReturnValue([]);

    await createOrg({ slug: 'other', name: 'Other Org', source: 'admin' });

    expect(db.org.create).toHaveBeenCalledWith({
      data: { slug: 'other', name: 'Other Org', settings: { awaitingOnboarding: true } },
      select: expect.any(Object),
    });
    expect(mockRunHooks).not.toHaveBeenCalled();
  });

  it('records the owed hooks in the same INSERT, then runs them after commit and before the platform agents', async () => {
    db.org.findUnique.mockResolvedValue(null);
    db.user.findUnique.mockResolvedValue(human(OWNER));
    db.org.create.mockResolvedValue(orgRow());
    mockHookKeys.mockReturnValue(['app:provider', 'app:package']);
    const order: string[] = [];
    let committed = false;
    db.$transaction.mockImplementationOnce(async (fn: (tx: typeof db) => Promise<unknown>) => {
      const result = await fn(db);
      committed = true;
      return result;
    });
    mockRunHooks.mockImplementation(async () => {
      expect(committed).toBe(true);
      order.push('hooks');
      return { succeeded: 2, failed: 0, dropped: 0 };
    });
    mockReconcile.mockImplementation(async () => {
      order.push('agents');
      return {};
    });

    await createOrg({ slug: 'other', name: 'Other Org', ownerUserId: OWNER, source: 'admin' });

    expect(db.org.create).toHaveBeenCalledWith({
      data: {
        slug: 'other',
        name: 'Other Org',
        settings: {
          orgCreated: { owed: ['app:provider', 'app:package'], source: 'admin' },
          awaitingOnboarding: true,
        },
      },
      select: expect.any(Object),
    });
    expect(mockRunHooks).toHaveBeenCalledWith(ORG, { ownerUserId: OWNER });
    expect(order).toEqual(['hooks', 'agents']);
  });

  it('returns the org as the hooks left it, not the row as inserted', async () => {
    const inserted = {
      ...orgRow(),
      settings: { orgCreated: { owed: ['app:x'], source: 'admin' } },
    };
    const after = { ...orgRow(), settings: null };
    db.org.findUnique
      .mockResolvedValueOnce(null) // slug free
      .mockResolvedValueOnce(after); // re-read after the hooks
    db.org.create.mockResolvedValue(inserted);
    mockHookKeys.mockReturnValue(['app:x']);

    const org = await createOrg({ slug: 'other', name: 'Other Org', source: 'admin' });

    expect(org.settings).toBeNull();
  });

  it("records an app's own call as `app` when it names no source", async () => {
    db.org.findUnique.mockResolvedValue(null);
    db.org.create.mockResolvedValue(orgRow());
    mockHookKeys.mockReturnValue(['app:provider']);
    mockRunHooks.mockResolvedValue({ succeeded: 1, failed: 0, dropped: 0 });

    await createOrg({ slug: 'other', name: 'Other Org' });

    expect(db.org.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          settings: {
            orgCreated: { owed: ['app:provider'], source: 'app' },
            awaitingOnboarding: true,
          },
        }),
      })
    );
    expect(mockRunHooks).toHaveBeenCalledWith(ORG, { ownerUserId: null });
  });

  it('creates an owner-less org when no owner is named', async () => {
    db.org.findUnique.mockResolvedValue(null);
    db.org.create.mockResolvedValue(orgRow());

    await createOrg({ slug: 'other', name: 'Other Org' });

    expect(db.user.findUnique).not.toHaveBeenCalled();
    expect(db.orgMembership.create).not.toHaveBeenCalled();
  });

  it('refuses a taken slug before writing anything', async () => {
    db.org.findUnique.mockResolvedValue({ id: 'someone-else' });

    const error = await refusal(() => createOrg({ slug: 'other', name: 'x' }));

    expect(error.code).toBe('SLUG_TAKEN');
    expect(db.org.create).not.toHaveBeenCalled();
    expect(mockReconcile).not.toHaveBeenCalled();
  });

  it('answers a slug taken by a race past the pre-check as SLUG_TAKEN, like the pre-check (t-814)', async () => {
    db.org.findUnique.mockResolvedValue(null); // free when checked
    db.org.create.mockRejectedValue(
      uniqueViolationError({ index: 'org_slug_key', modelName: 'Org' })
    );

    const error = await refusal(() => createOrg({ slug: 'other', name: 'x' }));

    expect(error.code).toBe('SLUG_TAKEN');
    expect(error.status).toBe(409);
    expect(mockReconcile).not.toHaveBeenCalled();
  });

  it('leaves a unique violation on another constraint to the shared handler (t-814)', async () => {
    db.org.findUnique.mockResolvedValue(null);
    db.user.findUnique.mockResolvedValue(human(OWNER));
    db.org.create.mockResolvedValue(orgRow());
    const collision = uniqueViolationError({
      index: 'org_membership_orgId_userId_key',
      modelName: 'OrgMembership',
    });
    db.orgMembership.create.mockRejectedValue(collision);

    await expect(createOrg({ slug: 'other', name: 'x', ownerUserId: OWNER })).rejects.toBe(
      collision
    );
  });

  it('refuses a missing owner, and the SERVICE account, without creating the org', async () => {
    db.org.findUnique.mockResolvedValue(null);
    db.user.findUnique.mockResolvedValueOnce(null);
    expect(
      (await refusal(() => createOrg({ slug: 'a', name: 'x', ownerUserId: OWNER }))).code
    ).toBe('USER_NOT_FOUND');

    db.user.findUnique.mockResolvedValueOnce({
      id: OWNER,
      role: PLATFORM_ADMIN_ROLE,
      accountType: 'SERVICE',
    });
    expect(
      (await refusal(() => createOrg({ slug: 'a', name: 'x', ownerUserId: OWNER }))).code
    ).toBe('USER_NOT_FOUND');

    expect(db.org.create).not.toHaveBeenCalled();
  });
});

describe('createSignupOrg (§134 t-1062)', () => {
  it('creates the org marked as awaiting its founder, with no member, and runs nothing yet', async () => {
    db.org.findUnique.mockResolvedValue(null);
    db.org.create.mockResolvedValue(orgRow());
    mockHookKeys.mockReturnValue(['app:provider']);

    await createSignupOrg({ slug: 'ada-1a2b3c4d', name: 'Ada’s organisation' });

    expect(db.org.create).toHaveBeenCalledWith({
      data: {
        slug: 'ada-1a2b3c4d',
        name: 'Ada’s organisation',
        settings: {
          orgCreated: { owed: ['app:provider'], source: 'signup' },
          awaitingFounder: true,
          awaitingOnboarding: true,
        },
      },
      select: expect.any(Object),
    });
    expect(db.orgMembership.create).not.toHaveBeenCalled();
    // A hook is told the owner, and there is none yet; the agents wait too.
    expect(mockRunHooks).not.toHaveBeenCalled();
    expect(mockReconcile).not.toHaveBeenCalled();
  });

  it('marks the org even when no org-created hook is registered', async () => {
    db.org.findUnique.mockResolvedValue(null);
    db.org.create.mockResolvedValue(orgRow());

    await createSignupOrg({ slug: 'ada-1a2b3c4d', name: 'Ada’s organisation' });

    expect(db.org.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          settings: { awaitingFounder: true, awaitingOnboarding: true },
        }),
      })
    );
  });

  it('refuses a taken slug like createOrg', async () => {
    db.org.findUnique.mockResolvedValue({ id: 'someone-else' });

    const error = await refusal(() => createSignupOrg({ slug: 'taken', name: 'X' }));

    expect(error.code).toBe('SLUG_TAKEN');
    expect(db.org.create).not.toHaveBeenCalled();
  });

  it('completeSignupOrg runs the deferred hooks with the founder as owner, then the platform agents', async () => {
    const order: string[] = [];
    mockRunHooks.mockImplementation(async () => {
      order.push('hooks');
      return { succeeded: 1, failed: 0, unregistered: 0 };
    });
    mockReconcile.mockImplementation(async () => {
      order.push('agents');
      return {};
    });

    await completeSignupOrg(ORG, OWNER);

    expect(mockRunHooks).toHaveBeenCalledWith(ORG, { ownerUserId: OWNER });
    expect(mockReconcile).toHaveBeenCalledWith(ORG);
    expect(order).toEqual(['hooks', 'agents']);
  });

  it('records the plan the signup chose in the same INSERT (§139 t-1096)', async () => {
    db.org.findUnique.mockResolvedValue(null);
    db.org.create.mockResolvedValue(orgRow());

    await createSignupOrg({ slug: 'org-1a2b3c4d', name: 'My organisation', signupPlanKey: 'pro' });

    expect(db.org.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          slug: 'org-1a2b3c4d',
          name: 'My organisation',
          settings: { awaitingFounder: true, signupPlan: 'pro', awaitingOnboarding: true },
        },
      })
    );
  });

  it('completeSignupOrg applies a free signup plan after the app’s hooks, so a default they write does not replace it', async () => {
    const order: string[] = [];
    mockRunHooks.mockImplementation(async () => {
      order.push('hooks');
      return { succeeded: 1, failed: 0, unregistered: 0 };
    });
    mockReconcile.mockImplementation(async () => {
      order.push('agents');
      return {};
    });
    mockApplyFreePlan.mockImplementation(async () => {
      order.push('plan');
    });

    await completeSignupOrg(ORG, OWNER);

    expect(mockApplyFreePlan).toHaveBeenCalledWith(ORG, OWNER, { fromSetup: true });
    expect(order).toEqual(['hooks', 'agents', 'plan']);
  });

  it('completeFoundedSignupOrgs sets up each org the release hands back, with its owner', async () => {
    mockRunHooks.mockResolvedValue({ succeeded: 1, failed: 0, unregistered: 0 });
    mockReconcile.mockResolvedValue({});
    db.$queryRaw.mockResolvedValue([{ orgId: ORG, ownerUserId: OWNER }]);

    await completeFoundedSignupOrgs(OWNER);

    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(mockRunHooks).toHaveBeenCalledWith(ORG, { ownerUserId: OWNER });
    expect(mockReconcile).toHaveBeenCalledWith(ORG);
  });

  it('completeFoundedSignupOrgs logs a failed release and sets nothing up, without throwing', async () => {
    db.$queryRaw.mockRejectedValue(new Error('connection reset'));

    await expect(completeFoundedSignupOrgs(OWNER)).resolves.toBeUndefined();

    expect(mockRunHooks).not.toHaveBeenCalled();
    expect(vi.mocked(logger.error)).toHaveBeenCalledWith(
      'Failed to release a verified founder’s signup org',
      expect.any(Error),
      { userId: OWNER }
    );
  });
});

describe('updateOrg', () => {
  it('drops the org’s names from the host cache when its status changes (§140 t-1138)', async () => {
    db.org.findUnique.mockResolvedValue(orgRow());
    db.org.update.mockResolvedValue(orgRow({ status: 'SUSPENDED' }));
    hostCache.liveSubdomainNamesOf.mockResolvedValue(['acme', 'acme-two']);
    hostCache.forgetSubdomainHost.mockClear();

    await updateOrg(ORG, { status: 'SUSPENDED' });

    expect(hostCache.liveSubdomainNamesOf).toHaveBeenCalledWith(ORG);
    expect(hostCache.forgetSubdomainHost.mock.calls).toEqual([['acme'], ['acme-two']]);
  });

  it('leaves the host cache alone when the status does not change', async () => {
    db.org.findUnique.mockResolvedValue(orgRow());
    db.org.update.mockResolvedValue(orgRow());
    hostCache.liveSubdomainNamesOf.mockClear();
    hostCache.forgetSubdomainHost.mockClear();

    await updateOrg(ORG, { name: 'Renamed', status: 'ACTIVE' });

    expect(hostCache.liveSubdomainNamesOf).not.toHaveBeenCalled();
    expect(hostCache.forgetSubdomainHost).not.toHaveBeenCalled();
  });

  it('renames, re-slugs and suspends an ordinary org', async () => {
    db.org.findUnique.mockResolvedValueOnce(orgRow()).mockResolvedValueOnce(null); // the org; slug free
    db.org.update.mockResolvedValue(orgRow({ slug: 'renamed', status: 'SUSPENDED' }));

    const updated = await updateOrg(ORG, { name: 'Renamed', slug: 'renamed', status: 'SUSPENDED' });

    expect(updated.status).toBe('SUSPENDED');
    expect(db.org.update).toHaveBeenCalledWith({
      where: { id: ORG },
      data: { name: 'Renamed', slug: 'renamed', status: 'SUSPENDED' },
      select: expect.any(Object),
    });
  });

  it('is a 404 for an org that does not exist', async () => {
    db.org.findUnique.mockResolvedValue(null);
    expect((await refusal(() => updateOrg(ORG, { name: 'x' }))).code).toBe('ORG_NOT_FOUND');
  });

  it('refuses to suspend the install org (ruling b), and never writes', async () => {
    db.org.findUnique.mockResolvedValue(orgRow({ id: INSTALL_ORG_ID, slug: INSTALL_ORG_SLUG }));

    const error = await refusal(() => updateOrg(INSTALL_ORG_ID, { status: 'SUSPENDED' }));

    expect(error.code).toBe('INSTALL_ORG_IMMUTABLE');
    expect(error.status).toBe(400);
    expect(db.org.update).not.toHaveBeenCalled();
  });

  it('refuses to re-slug the install org but lets it be renamed', async () => {
    db.org.findUnique.mockResolvedValue(orgRow({ id: INSTALL_ORG_ID, slug: INSTALL_ORG_SLUG }));
    expect((await refusal(() => updateOrg(INSTALL_ORG_ID, { slug: 'acme' }))).code).toBe(
      'INSTALL_ORG_IMMUTABLE'
    );

    db.org.update.mockResolvedValue(orgRow({ id: INSTALL_ORG_ID, slug: INSTALL_ORG_SLUG }));
    await updateOrg(INSTALL_ORG_ID, { name: 'Acme Ltd' });
    expect(db.org.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: INSTALL_ORG_ID }, data: { name: 'Acme Ltd' } })
    );
  });

  it('tolerates the install org being told its own status and slug again', async () => {
    // A PATCH that echoes the current values is not a change.
    db.org.findUnique.mockResolvedValue(orgRow({ id: INSTALL_ORG_ID, slug: INSTALL_ORG_SLUG }));
    db.org.update.mockResolvedValue(orgRow({ id: INSTALL_ORG_ID, slug: INSTALL_ORG_SLUG }));
    await expect(
      updateOrg(INSTALL_ORG_ID, { status: 'ACTIVE', slug: INSTALL_ORG_SLUG })
    ).resolves.toBeDefined();
  });

  it('refuses a slug another org holds', async () => {
    db.org.findUnique.mockResolvedValueOnce(orgRow()).mockResolvedValueOnce({ id: 'someone-else' });
    expect((await refusal(() => updateOrg(ORG, { slug: 'taken' }))).code).toBe('SLUG_TAKEN');
    expect(db.org.update).not.toHaveBeenCalled();
  });

  it('answers a rename racing another past the slug check as SLUG_TAKEN (t-814)', async () => {
    db.org.findUnique.mockResolvedValueOnce(orgRow()).mockResolvedValueOnce(null); // free when checked
    db.org.update.mockRejectedValue(
      uniqueViolationError({ index: 'org_slug_key', modelName: 'Org' })
    );

    const error = await refusal(() => updateOrg(ORG, { slug: 'renamed' }));

    expect(error.code).toBe('SLUG_TAKEN');
    expect(error.status).toBe(409);
  });

  it('leaves a unique violation on another constraint of a rename to the shared handler', async () => {
    db.org.findUnique.mockResolvedValueOnce(orgRow()).mockResolvedValueOnce(null);
    const collision = uniqueViolationError({ index: 'some_other_key', modelName: 'Org' });
    db.org.update.mockRejectedValue(collision);

    await expect(updateOrg(ORG, { slug: 'renamed' })).rejects.toBe(collision);
  });
});

describe('addMember', () => {
  beforeEach(() => {
    db.org.findUnique.mockResolvedValue(orgRow());
    db.user.findUnique.mockResolvedValue(human(OTHER));
    db.orgMembership.findUnique.mockResolvedValue(null);
    db.orgMembership.create.mockImplementation(({ data }: { data: object }) =>
      Promise.resolve({ id: 'm1', createdAt: new Date(), updatedAt: new Date(), ...data })
    );
  });

  it('adds with the role asked for', async () => {
    db.orgMembership.count.mockResolvedValue(3);
    const membership = await addMember(ORG, OTHER, ORG_ADMIN_ROLE, AS_OWNER);
    expect(membership.role).toBe(ORG_ADMIN_ROLE);
    // An explicit role is honoured even on an empty org — the caller chose it.
    expect(db.orgMembership.count).not.toHaveBeenCalled();
  });

  it('pays a surviving signup record before adding, and clears it (t-838)', async () => {
    // Their signup decided org INVITED and its write failed; an admin now adds
    // them to ORG. They get both, and the record goes, so a later removal
    // from every org is never healed back.
    const INVITED = 'cmorg000000000000000invtd';
    db.user.findUnique.mockResolvedValue({
      ...human(OTHER),
      signupOrgId: INVITED,
      signupOrgRole: ORG_ADMIN_ROLE,
    });
    db.org.findUnique.mockResolvedValue(orgRow());
    db.orgMembership.count.mockResolvedValue(3);

    await addMember(ORG, OTHER, DEFAULT_ORG_ROLE, AS_OWNER);

    expect(db.orgMembership.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: { orgId: INVITED, userId: OTHER, role: ORG_ADMIN_ROLE },
      })
    );
    expect(db.orgMembership.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: { orgId: ORG, userId: OTHER, role: DEFAULT_ORG_ROLE } })
    );
    expect(db.user.update).toHaveBeenCalledWith({
      where: { id: OTHER },
      data: { signupOrgId: null, signupOrgRole: null, signupOrgTiers: [] },
    });
  });

  it('runs the deferred setup of a signup org the heal founded, after the add (t-1062)', async () => {
    const FOUNDED = 'cmorg00000000000000founded';
    db.user.findUnique.mockResolvedValue({
      ...human(OTHER),
      signupOrgId: FOUNDED,
      signupOrgRole: ORG_OWNER_ROLE,
    });
    db.org.findUnique.mockResolvedValue(orgRow());
    db.orgMembership.count.mockResolvedValue(3);
    db.$executeRaw.mockResolvedValue(1); // the founder's mark removed
    mockRunHooks.mockResolvedValue({ succeeded: 0, failed: 0, unregistered: 0 });
    mockReconcile.mockResolvedValue({});

    await addMember(ORG, OTHER, DEFAULT_ORG_ROLE, AS_OWNER);

    await vi.waitFor(() => expect(mockReconcile).toHaveBeenCalledWith(FOUNDED));
    expect(mockRunHooks).toHaveBeenCalledWith(FOUNDED, { ownerUserId: OTHER });
  });

  it('a role the caller asked for wins over the one a healed record wrote for the same org (review round 3)', async () => {
    db.user.findUnique.mockResolvedValue({
      ...human(OTHER),
      signupOrgId: ORG,
      signupOrgRole: DEFAULT_ORG_ROLE,
    });
    db.orgMembership.count.mockResolvedValue(3);
    // The healed row is what the second read finds.
    db.orgMembership.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'm1', orgId: ORG, userId: OTHER, role: DEFAULT_ORG_ROLE });
    db.orgMembership.update.mockResolvedValue({
      id: 'm1',
      orgId: ORG,
      userId: OTHER,
      role: ORG_ADMIN_ROLE,
    });

    const membership = await addMember(ORG, OTHER, ORG_ADMIN_ROLE, AS_OWNER);

    expect(membership.role).toBe(ORG_ADMIN_ROLE);
    expect(db.orgMembership.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { role: ORG_ADMIN_ROLE } })
    );
    expect(db.orgMembership.create).not.toHaveBeenCalled();
  });

  it('defaults to MEMBER in an owned org, and OWNER for the first member of an empty one', async () => {
    db.orgMembership.count.mockResolvedValueOnce(1);
    expect((await addMember(ORG, OTHER, undefined, AS_OWNER)).role).toBe(DEFAULT_ORG_ROLE);

    db.orgMembership.count.mockResolvedValueOnce(0);
    expect((await addMember(ORG, OTHER, undefined, AS_OWNER)).role).toBe(ORG_OWNER_ROLE);
  });

  // #1178, the same rule as the invitation path (takesFirstOwnership).
  describe('the first-owner bootstrap counts non-staff members', () => {
    // Rows as the fake count reads them; `staff` marks a platform admin's.
    function orgHas(rows: Array<{ orgId: string; role: string; staff?: boolean }>): void {
      db.orgMembership.count.mockImplementation(
        ({ where }: { where: { orgId: string; role?: string; user?: unknown } }) =>
          Promise.resolve(
            rows.filter(
              (r) =>
                r.orgId === where.orgId &&
                (!where.role || r.role === where.role) &&
                (!where.user || !r.staff)
            ).length
          )
      );
    }

    it('staff in the org as ADMIN do not stop the first real member owning it', async () => {
      orgHas([{ orgId: ORG, role: ORG_ADMIN_ROLE, staff: true }]);

      expect((await addMember(ORG, OTHER, undefined, AS_PLATFORM)).role).toBe(ORG_OWNER_ROLE);
      expect(db.orgMembership.count).toHaveBeenCalledWith({
        where: {
          orgId: ORG,
          user: { role: { not: PLATFORM_ADMIN_ROLE }, NOT: { accountType: 'SERVICE' } },
        },
      });
    });

    // Security review of #1178: an org ADMIN in an org with no OWNER (its last
    // owner erased) must not pick the next owner by adding with no role —
    // their own second account included. OWNER needs owner standing.
    it('an org ADMIN adding with no role to an owner-less org adds a MEMBER', async () => {
      orgHas([{ orgId: ORG, role: ORG_ADMIN_ROLE }]);

      expect((await addMember(ORG, OTHER, undefined, AS_ADMIN)).role).toBe(DEFAULT_ORG_ROLE);
    });

    // Code review: even with no non-staff member left, the bootstrap needs the
    // actor's owner standing, as an explicit OWNER does.
    it('an actor without owner standing never triggers it, even in a staff-only org', async () => {
      orgHas([{ orgId: ORG, role: ORG_ADMIN_ROLE, staff: true }]);

      expect((await addMember(ORG, OTHER, undefined, AS_ADMIN)).role).toBe(DEFAULT_ORG_ROLE);
      expect((await addMember(ORG, OTHER, undefined, AS_OWNER)).role).toBe(ORG_OWNER_ROLE);
    });
  });

  it('never gives the bootstrap to platform staff, who are given OWNER explicitly', async () => {
    db.orgMembership.count.mockResolvedValue(0);
    db.user.findUnique.mockResolvedValue(human(OTHER, PLATFORM_ADMIN_ROLE));

    expect((await addMember(ORG, OTHER, undefined, AS_PLATFORM)).role).toBe(DEFAULT_ORG_ROLE);
    expect((await addMember(ORG, OTHER, ORG_OWNER_ROLE, AS_PLATFORM)).role).toBe(ORG_OWNER_ROLE);
  });

  it('is a 409 for an existing member', async () => {
    db.orgMembership.findUnique.mockResolvedValue({ id: 'm0' });
    const error = await refusal(() => addMember(ORG, OTHER, undefined, AS_OWNER));
    expect(error.code).toBe('ALREADY_MEMBER');
    expect(error.status).toBe(409);
    expect(db.orgMembership.create).not.toHaveBeenCalled();
  });

  it('is a 404 for a missing org, and for a missing or SERVICE user', async () => {
    db.org.findUnique.mockResolvedValueOnce(null);
    expect((await refusal(() => addMember(ORG, OTHER, undefined, AS_OWNER))).code).toBe(
      'ORG_NOT_FOUND'
    );

    db.user.findUnique.mockResolvedValueOnce(null);
    expect((await refusal(() => addMember(ORG, OTHER, undefined, AS_OWNER))).code).toBe(
      'USER_NOT_FOUND'
    );

    db.user.findUnique.mockResolvedValueOnce({ id: OTHER, role: 'ADMIN', accountType: 'SERVICE' });
    expect((await refusal(() => addMember(ORG, OTHER, undefined, AS_OWNER))).code).toBe(
      'USER_NOT_FOUND'
    );
    expect(db.orgMembership.create).not.toHaveBeenCalled();
  });

  describe('on the install org', () => {
    beforeEach(() => {
      db.org.findUnique.mockResolvedValue(orgRow({ id: INSTALL_ORG_ID, slug: INSTALL_ORG_SLUG }));
    });

    it('refuses a role from the body — the role follows the platform role', async () => {
      const error = await refusal(() => addMember(INSTALL_ORG_ID, OTHER, ORG_OWNER_ROLE, AS_OWNER));
      expect(error.code).toBe('INSTALL_ORG_MEMBERSHIP');
      expect(db.orgMembership.create).not.toHaveBeenCalled();
    });

    it('writes the rule’s answer: OWNER for a human platform admin, MEMBER otherwise', async () => {
      db.user.findUnique.mockResolvedValueOnce(human(OTHER, PLATFORM_ADMIN_ROLE));
      expect((await addMember(INSTALL_ORG_ID, OTHER, undefined, AS_OWNER)).role).toBe(
        ORG_OWNER_ROLE
      );

      db.user.findUnique.mockResolvedValueOnce(human(OTHER));
      expect((await addMember(INSTALL_ORG_ID, OTHER, undefined, AS_OWNER)).role).toBe(
        DEFAULT_ORG_ROLE
      );
      // The count arm is not consulted: the install org's rule is the platform role.
      expect(db.orgMembership.count).not.toHaveBeenCalled();
    });
  });
});

describe('addMember — the seats limit (§135 t-1035)', () => {
  const seatsRefusal = () =>
    new APIError('Your organisation has reached its limit of 3 for Seats.', 'FORBIDDEN', 403, {
      reason: 'meter_limit_reached',
    });
  /** An open invitation for OTHER into `orgId`, as pendingInvitationsFor reads it. */
  const invitedInto = (orgId: string | undefined) =>
    mockPendingFor.mockResolvedValue({
      readable: [
        {
          id: 'inv-1',
          email: `${OTHER}@example.com`,
          metadata: { name: 'O', role: DEFAULT_USER_ROLE, invitedBy: OWNER, invitedAt: 'x', orgId },
          expiresAt: new Date(),
          createdAt: new Date(),
        },
      ],
      unreadable: 0,
    });

  beforeEach(() => {
    db.org.findUnique.mockResolvedValue(orgRow());
    db.user.findUnique.mockResolvedValue(human(OTHER));
    db.orgMembership.findUnique.mockResolvedValue(null);
    db.orgMembership.create.mockImplementation(({ data }: { data: object }) =>
      Promise.resolve({ id: 'm1', createdAt: new Date(), updatedAt: new Date(), ...data })
    );
  });

  it('refuses an org admin at the limit, and adds nobody', async () => {
    mockRefuseSeats.mockRejectedValue(seatsRefusal());

    const error = await addMember(ORG, OTHER, DEFAULT_ORG_ROLE, AS_ADMIN).catch((e) => e);

    expect(error).toBeInstanceOf(APIError);
    expect(error.status).toBe(403);
    expect(mockRefuseSeats).toHaveBeenCalledWith(ORG, AS_ADMIN, {
      alreadyHeld: expect.any(Function),
    });
    expect(db.orgMembership.create).not.toHaveBeenCalled();
  });

  it('answers a request wrong for another reason with that reason, not the limit', async () => {
    mockRefuseSeats.mockRejectedValue(seatsRefusal());
    db.orgMembership.findUnique.mockResolvedValue({ id: 'existing' });

    expect((await refusal(() => addMember(ORG, OTHER, DEFAULT_ORG_ROLE, AS_ADMIN))).code).toBe(
      'ALREADY_MEMBER'
    );

    db.user.findUnique.mockResolvedValue(null);
    expect((await refusal(() => addMember(ORG, OTHER, DEFAULT_ORG_ROLE, AS_ADMIN))).code).toBe(
      'USER_NOT_FOUND'
    );
    expect(mockRefuseSeats).not.toHaveBeenCalled();
  });

  /** What addMember answers when the seats check asks whether the seat is held. */
  async function heldAnswer(): Promise<boolean> {
    let answer: boolean | undefined;
    mockRefuseSeats.mockImplementation(
      async (_orgId: string, _actor: unknown, options: { alreadyHeld: () => Promise<boolean> }) => {
        answer = await options.alreadyHeld();
      }
    );
    await addMember(ORG, OTHER, DEFAULT_ORG_ROLE, AS_ADMIN);
    if (answer === undefined) throw new Error('alreadyHeld was not asked');
    return answer;
  }

  it('says the seat is held for a user whose invitation into the org takes one', async () => {
    invitedInto(ORG);

    expect(await heldAnswer()).toBe(true);
    expect(mockPendingFor).toHaveBeenCalledWith(`${OTHER}@example.com`);
  });

  it('does not for an invitation into another org, or one that makes staff', async () => {
    invitedInto('cmorg000000000000000elsew');
    expect(await heldAnswer()).toBe(false);

    mockPendingFor.mockResolvedValue({
      readable: [
        {
          id: 'inv-2',
          email: `${OTHER}@example.com`,
          metadata: {
            name: 'O',
            role: PLATFORM_ADMIN_ROLE,
            invitedBy: OWNER,
            invitedAt: 'x',
            orgId: ORG,
          },
          expiresAt: new Date(),
          createdAt: new Date(),
        },
      ],
      unreadable: 0,
    });
    expect(await heldAnswer()).toBe(false);
  });

  it('reads a failed invitation lookup as a held seat, and logs it', async () => {
    mockPendingFor.mockRejectedValue(new Error('db down'));

    expect(await heldAnswer()).toBe(true);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('seats check'),
      expect.objectContaining({ orgId: ORG, error: 'db down' })
    );
  });

  it('reads no invitations unless the seats check asks', async () => {
    await addMember(ORG, OTHER, DEFAULT_ORG_ROLE, AS_ADMIN);

    expect(mockPendingFor).not.toHaveBeenCalled(); // test-review:accept no_arg_called — lazy: asked only at the limit
  });

  it('takes no seat for a user who is platform staff', async () => {
    db.user.findUnique.mockResolvedValue(human(OTHER, PLATFORM_ADMIN_ROLE));

    await addMember(ORG, OTHER, DEFAULT_ORG_ROLE, AS_ADMIN);

    expect(mockRefuseSeats).not.toHaveBeenCalled(); // test-review:accept no_arg_called — staff take no seat, so nothing is checked
    expect(db.orgMembership.create).toHaveBeenCalledTimes(1);
  });

  it("passes an accepted invitation's held seat to the seats check, which decides", async () => {
    await addMember(ORG, OTHER, DEFAULT_ORG_ROLE, AS_OWNER, undefined, { seatHeld: true });

    expect(mockRefuseSeats).toHaveBeenCalledWith(
      ORG,
      AS_OWNER,
      expect.objectContaining({ seatHeld: true })
    );
    expect(db.orgMembership.create).toHaveBeenCalledTimes(1);
  });

  it('hands the actor to the seats check, which never refuses platform staff', async () => {
    await addMember(ORG, OTHER, DEFAULT_ORG_ROLE, AS_PLATFORM);

    expect(mockRefuseSeats).toHaveBeenCalledWith(ORG, AS_PLATFORM, expect.anything());
  });
});

describe('changeMemberRole — the last-OWNER guard', () => {
  beforeEach(() => {
    db.orgMembership.update.mockImplementation(
      ({
        where,
        data,
      }: {
        where: { orgId_userId: { orgId: string; userId: string } };
        data: { role: string };
      }) =>
        Promise.resolve({
          id: 'm1',
          orgId: where.orgId_userId.orgId,
          userId: where.orgId_userId.userId,
          role: data.role,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
    );
  });

  it('refuses to demote the only OWNER of a populated org', async () => {
    // Two members: one OWNER, one MEMBER. Demoting the OWNER would leave
    // nobody who can administer the org.
    db.orgMembership.findUnique.mockResolvedValue({ role: ORG_OWNER_ROLE });
    db.orgMembership.count.mockResolvedValue(1);

    const error = await refusal(() => changeMemberRole(ORG, OWNER, DEFAULT_ORG_ROLE, AS_OWNER));

    expect(error.code).toBe('LAST_OWNER');
    expect(error.status).toBe(400);
    expect(db.orgMembership.count).toHaveBeenCalledWith({
      where: { orgId: ORG, role: ORG_OWNER_ROLE },
    });
    expect(db.orgMembership.update).not.toHaveBeenCalled();
    // The read, the count and the (refused) write share one transaction.
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it('demotes an OWNER once a second OWNER stands', async () => {
    db.orgMembership.findUnique.mockResolvedValue({ role: ORG_OWNER_ROLE });
    db.orgMembership.count.mockResolvedValue(2);

    const updated = await changeMemberRole(ORG, OWNER, ORG_ADMIN_ROLE, AS_OWNER);

    expect(updated.role).toBe(ORG_ADMIN_ROLE);
    expect(db.orgMembership.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId_userId: { orgId: ORG, userId: OWNER } },
        data: { role: ORG_ADMIN_ROLE },
      })
    );
  });

  it('promotes without counting — adding an OWNER never needs the guard', async () => {
    db.orgMembership.findUnique.mockResolvedValue({ role: DEFAULT_ORG_ROLE });
    await changeMemberRole(ORG, OTHER, ORG_OWNER_ROLE, AS_OWNER);
    expect(db.orgMembership.count).not.toHaveBeenCalled();
  });

  it('re-affirming OWNER on the only OWNER is not a demotion', async () => {
    db.orgMembership.findUnique.mockResolvedValue({ role: ORG_OWNER_ROLE });
    await changeMemberRole(ORG, OWNER, ORG_OWNER_ROLE, AS_OWNER);
    expect(db.orgMembership.count).not.toHaveBeenCalled();
    expect(db.orgMembership.update).toHaveBeenCalled();
  });

  it('is a 404 for a non-member', async () => {
    db.orgMembership.findUnique.mockResolvedValue(null);
    const error = await refusal(() => changeMemberRole(ORG, OTHER, ORG_ADMIN_ROLE, AS_OWNER));
    expect(error.code).toBe('NOT_A_MEMBER');
    expect(error.status).toBe(404);
  });

  it('refuses the install org before any read', async () => {
    const error = await refusal(() =>
      changeMemberRole(INSTALL_ORG_ID, OWNER, DEFAULT_ORG_ROLE, AS_OWNER)
    );
    expect(error.code).toBe('INSTALL_ORG_MEMBERSHIP');
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.orgMembership.findUnique).not.toHaveBeenCalled();
  });
});

describe('removeMember', () => {
  it('refuses to remove the only OWNER of a populated org', async () => {
    db.orgMembership.findUnique.mockResolvedValue({ role: ORG_OWNER_ROLE });
    db.orgMembership.count.mockResolvedValue(1);

    const error = await refusal(() => removeMember(ORG, OWNER, AS_OWNER));

    expect(error.code).toBe('LAST_OWNER');
    expect(db.orgMembership.delete).not.toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it('removes an OWNER once a second OWNER stands, and revokes only their sessions in this org', async () => {
    db.orgMembership.findUnique.mockResolvedValue({ role: ORG_OWNER_ROLE });
    db.orgMembership.count.mockResolvedValue(2);
    mockRevoke.mockResolvedValue(2);

    const result = await removeMember(ORG, OWNER, AS_OWNER);

    expect(db.orgMembership.delete).toHaveBeenCalledWith({
      where: { orgId_userId: { orgId: ORG, userId: OWNER } },
    });
    expect(mockRevoke).toHaveBeenCalledWith({
      userId: OWNER,
      activeOrgId: ORG,
      reason: 'removed from org',
    });
    expect(result.revokedSessions).toBe(2);
  });

  it('removes a MEMBER without counting owners', async () => {
    db.orgMembership.findUnique.mockResolvedValue({ role: DEFAULT_ORG_ROLE });
    await removeMember(ORG, OTHER, AS_OWNER);
    expect(db.orgMembership.count).not.toHaveBeenCalled();
    expect(db.orgMembership.delete).toHaveBeenCalled();
  });

  it('is a 404 for a non-member, and revokes nothing', async () => {
    db.orgMembership.findUnique.mockResolvedValue(null);
    expect((await refusal(() => removeMember(ORG, OTHER, AS_OWNER))).code).toBe('NOT_A_MEMBER');
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it('refuses the install org before any read — an account leaves it by erasure', async () => {
    const error = await refusal(() => removeMember(INSTALL_ORG_ID, OTHER, AS_OWNER));
    expect(error.code).toBe('INSTALL_ORG_MEMBERSHIP');
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
  });
});

describe('syncInstallMembershipRole (ruling a)', () => {
  beforeEach(() => {
    db.orgMembership.upsert.mockImplementation(({ update }: { update: { role: string } }) =>
      Promise.resolve({
        id: 'm1',
        orgId: INSTALL_ORG_ID,
        userId: OWNER,
        role: update.role,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
    );
  });

  it('makes a promoted human admin an install OWNER', async () => {
    const membership = await syncInstallMembershipRole(human(OWNER, PLATFORM_ADMIN_ROLE));
    expect(membership.role).toBe(ORG_OWNER_ROLE);
    expect(db.orgMembership.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId_userId: { orgId: INSTALL_ORG_ID, userId: OWNER } },
        update: { role: ORG_OWNER_ROLE },
        create: { orgId: INSTALL_ORG_ID, userId: OWNER, role: ORG_OWNER_ROLE },
      })
    );
  });

  it('makes a demoted admin an install MEMBER — the over-grant the ruling closes', async () => {
    const membership = await syncInstallMembershipRole(human(OWNER, DEFAULT_USER_ROLE));
    expect(membership.role).toBe(DEFAULT_ORG_ROLE);
  });

  it('never makes the SERVICE account an OWNER, whatever its platform role', async () => {
    await syncInstallMembershipRole({
      id: OWNER,
      role: PLATFORM_ADMIN_ROLE,
      accountType: 'SERVICE',
    });
    expect(db.orgMembership.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { role: DEFAULT_ORG_ROLE } })
    );
  });

  it('accepts a transaction client', async () => {
    const tx = {
      orgMembership: { upsert: vi.fn().mockResolvedValue({ role: DEFAULT_ORG_ROLE }) },
      user: { findUnique: vi.fn().mockResolvedValue(null) },
      org: { findUnique: vi.fn() },
    };
    await syncInstallMembershipRole(human(OWNER), tx as never);
    expect(tx.orgMembership.upsert).toHaveBeenCalled();
    expect(db.orgMembership.upsert).not.toHaveBeenCalled();
  });
});

describe('only an OWNER confers or revokes OWNER — the takeover an ADMIN cannot do', () => {
  beforeEach(() => {
    db.org.findUnique.mockResolvedValue(orgRow());
    db.user.findUnique.mockResolvedValue(human(OTHER));
    db.orgMembership.count.mockResolvedValue(2);
    db.orgMembership.update.mockImplementation(({ data }: { data: { role: string } }) =>
      Promise.resolve({
        id: 'm1',
        orgId: ORG,
        userId: OWNER,
        role: data.role,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
    );
    db.orgMembership.create.mockImplementation(({ data }: { data: object }) =>
      Promise.resolve({ id: 'm2', createdAt: new Date(), updatedAt: new Date(), ...data })
    );
  });

  it('an ADMIN cannot promote anyone — themself included — to OWNER', async () => {
    db.orgMembership.findUnique.mockResolvedValue({ role: ORG_ADMIN_ROLE });
    const error = await refusal(() => changeMemberRole(ORG, OTHER, ORG_OWNER_ROLE, AS_ADMIN));
    expect(error.code).toBe('OWNER_STANDING');
    expect(error.status).toBe(403);
    expect(db.orgMembership.update).not.toHaveBeenCalled();
    // Refused before the transaction opens: the answer needs no row.
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('an ADMIN cannot demote an OWNER, even when another OWNER stands', async () => {
    db.orgMembership.findUnique.mockResolvedValue({ role: ORG_OWNER_ROLE });
    const error = await refusal(() => changeMemberRole(ORG, OWNER, ORG_ADMIN_ROLE, AS_ADMIN));
    expect(error.code).toBe('OWNER_STANDING');
    expect(db.orgMembership.update).not.toHaveBeenCalled();
  });

  it('an ADMIN cannot remove an OWNER, even when another OWNER stands — the appointer stays', async () => {
    db.orgMembership.findUnique.mockResolvedValue({ role: ORG_OWNER_ROLE });
    const error = await refusal(() => removeMember(ORG, OWNER, AS_ADMIN));
    expect(error.code).toBe('OWNER_STANDING');
    expect(db.orgMembership.delete).not.toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it('an ADMIN cannot add a member as OWNER', async () => {
    db.orgMembership.findUnique.mockResolvedValue(null);
    const error = await refusal(() => addMember(ORG, OTHER, ORG_OWNER_ROLE, AS_ADMIN));
    expect(error.code).toBe('OWNER_STANDING');
    expect(db.orgMembership.create).not.toHaveBeenCalled();
  });

  it('an ADMIN still manages MEMBERs and other ADMINs', async () => {
    db.orgMembership.findUnique.mockResolvedValue({ role: DEFAULT_ORG_ROLE });
    await expect(changeMemberRole(ORG, OTHER, ORG_ADMIN_ROLE, AS_ADMIN)).resolves.toMatchObject({
      role: ORG_ADMIN_ROLE,
    });
    db.orgMembership.findUnique.mockResolvedValue({ role: ORG_ADMIN_ROLE });
    await expect(removeMember(ORG, OTHER, AS_ADMIN)).resolves.toEqual({ revokedSessions: 0 });
    db.orgMembership.findUnique.mockResolvedValue(null);
    await expect(addMember(ORG, OTHER, ORG_ADMIN_ROLE, AS_ADMIN)).resolves.toMatchObject({
      role: ORG_ADMIN_ROLE,
    });
  });

  it('an OWNER, and a platform admin from anywhere, may do all three', async () => {
    for (const actor of [AS_OWNER, AS_PLATFORM]) {
      db.orgMembership.findUnique.mockResolvedValue({ role: ORG_ADMIN_ROLE });
      await expect(changeMemberRole(ORG, OTHER, ORG_OWNER_ROLE, actor)).resolves.toMatchObject({
        role: ORG_OWNER_ROLE,
      });
      db.orgMembership.findUnique.mockResolvedValue({ role: ORG_OWNER_ROLE });
      await expect(removeMember(ORG, OWNER, actor)).resolves.toEqual({ revokedSessions: 0 });
      db.orgMembership.findUnique.mockResolvedValue(null);
      await expect(addMember(ORG, OTHER, ORG_OWNER_ROLE, actor)).resolves.toMatchObject({
        role: ORG_OWNER_ROLE,
      });
    }
  });

  it('a role change is logged by its route, not here as well (t-1128)', async () => {
    const { logger } = await import('@/lib/logging');
    db.orgMembership.findUnique.mockResolvedValue({ role: ORG_OWNER_ROLE });
    db.orgMembership.count.mockResolvedValue(2);
    await changeMemberRole(ORG, OWNER, ORG_ADMIN_ROLE, AS_OWNER);
    expect(logger.info).not.toHaveBeenCalledWith('Org member role changed', expect.anything());
  });

  it('the owner-count transactions run SERIALIZABLE', async () => {
    db.orgMembership.findUnique.mockResolvedValue({ role: ORG_OWNER_ROLE });
    await changeMemberRole(ORG, OWNER, ORG_ADMIN_ROLE, AS_OWNER);
    await removeMember(ORG, OWNER, AS_OWNER);
    for (const call of db.$transaction.mock.calls) {
      expect(call[1]).toEqual({ isolationLevel: 'Serializable' });
    }
    expect(db.$transaction).toHaveBeenCalledTimes(2);
  });
});

describe('resolveOrgResource', () => {
  it('names an existing org as an ownerless org resource', async () => {
    db.org.findUnique.mockResolvedValue({ id: ORG });
    await expect(resolveOrgResource({ id: ORG })).resolves.toEqual({
      kind: 'org',
      id: ORG,
      orgId: ORG,
    });
    // One column, keyed off the URL: it runs before the policy decides.
    expect(db.org.findUnique).toHaveBeenCalledWith({ where: { id: ORG }, select: { id: true } });
  });

  it('answers null — which the guard refuses — for a missing org or a malformed segment', async () => {
    db.org.findUnique.mockResolvedValue(null);
    await expect(resolveOrgResource({ id: ORG })).resolves.toBeNull();

    db.org.findUnique.mockClear();
    await expect(resolveOrgResource({ id: 'has space' })).resolves.toBeNull();
    await expect(resolveOrgResource(undefined)).resolves.toBeNull();
    expect(db.org.findUnique).not.toHaveBeenCalled();
  });
});

describe('updateOrg — the retention slice (§108 t-713)', () => {
  /** The org row, then what the transaction re-reads before merging. */
  function stored(settings: unknown): void {
    db.org.findUnique.mockResolvedValueOnce(orgRow()).mockResolvedValueOnce({ settings });
    db.org.update.mockResolvedValue(orgRow());
  }

  it('replaces the retention slice and carries a fork’s own keys across', async () => {
    stored({ branding: { logo: 'x' }, retention: { webhookRetentionDays: 7 } });

    await updateOrg(ORG, { settings: { retention: { executionRetentionDays: 365 } } });

    expect(db.org.update).toHaveBeenCalledWith({
      where: { id: ORG },
      data: {
        settings: { branding: { logo: 'x' }, retention: { executionRetentionDays: 365 } },
      },
      select: expect.any(Object),
    });
  });

  it('reads and writes in one SERIALIZABLE transaction, so a concurrent patch cannot lose a slice', async () => {
    stored({ branding: { logo: 'x' } });

    await updateOrg(ORG, { settings: { retention: { executionRetentionDays: 365 } } });

    expect(db.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ isolationLevel: 'Serializable' })
    );
  });

  it('writes the other fields in the same transaction as the slice', async () => {
    stored({});

    await updateOrg(ORG, {
      name: 'Renamed',
      settings: { retention: { costLogRetentionDays: 90 } },
    });

    expect(db.org.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { name: 'Renamed', settings: { retention: { costLogRetentionDays: 90 } } },
      })
    );
  });

  it('nulls the column when clearing the slice leaves nothing behind', async () => {
    stored({ retention: { webhookRetentionDays: 7 } });

    await updateOrg(ORG, { settings: { retention: null } });

    expect(db.org.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { settings: Prisma.DbNull } })
    );
  });

  it('reports the settings the write replaced, read inside its transaction', async () => {
    // What the caps audit entry records as "from" (§110 t-788).
    const before = { quotas: { monthlyBudgetUsd: 10 }, branding: { logo: 'x' } };
    stored(before);

    const result = await updateOrgReportingPrevious(ORG, {
      settings: { quotas: { monthlyBudgetUsd: 20 } },
    });

    expect(result.previousSettings).toEqual(before);
    expect(result.org).toEqual(orgRow());
  });

  it('reports the current settings as the previous ones for a patch that leaves them alone', async () => {
    db.org.findUnique.mockResolvedValue({ ...orgRow(), settings: { branding: { logo: 'y' } } });
    db.org.update.mockResolvedValue(orgRow());

    const result = await updateOrgReportingPrevious(ORG, { name: 'Renamed' });

    expect(result.previousSettings).toEqual({ branding: { logo: 'y' } });
  });

  it('takes no transaction when the patch does not touch settings', async () => {
    db.org.findUnique.mockResolvedValue(orgRow());
    db.org.update.mockResolvedValue(orgRow());

    await updateOrg(ORG, { name: 'Renamed' });

    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('is a 404 when the org is erased between the read and the merge', async () => {
    db.org.findUnique.mockResolvedValueOnce(orgRow()).mockResolvedValueOnce(null);

    const error = await refusal(() =>
      updateOrg(ORG, { settings: { retention: { costLogRetentionDays: 90 } } })
    );

    expect(error.code).toBe('ORG_NOT_FOUND');
    expect(db.org.update).not.toHaveBeenCalled();
  });
});

describe('checkInvitationInto (§111 t-813)', () => {
  it('refuses an OWNER invitation without owner standing before any read', async () => {
    const error = await refusal(() => checkInvitationInto(ORG, ORG_OWNER_ROLE, AS_ADMIN));

    expect(error.code).toBe('OWNER_STANDING');
    expect(error.status).toBe(403);
    expect(db.org.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ['a platform admin', AS_PLATFORM],
    ['an org OWNER', AS_OWNER],
  ])('lets %s invite an OWNER into an active org', async (_label, actor) => {
    db.org.findUnique.mockResolvedValue(orgRow());

    // Answers the org it checked, so the route can name it in the email (#1199).
    await expect(checkInvitationInto(ORG, ORG_OWNER_ROLE, actor)).resolves.toEqual(orgRow());

    expect(db.org.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: ORG } }));
  });

  it('refuses the install org before any read', async () => {
    const error = await refusal(() => checkInvitationInto(INSTALL_ORG_ID, undefined, AS_PLATFORM));

    expect(error.code).toBe('INSTALL_ORG_MEMBERSHIP');
    expect(error.status).toBe(400);
    expect(db.org.findUnique).not.toHaveBeenCalled();
  });

  it('gives the install org as the reason even to an ADMIN asking for OWNER', async () => {
    const error = await refusal(() =>
      checkInvitationInto(INSTALL_ORG_ID, ORG_OWNER_ROLE, AS_ADMIN)
    );

    expect(error.code).toBe('INSTALL_ORG_MEMBERSHIP');
  });

  it('is ORG_NOT_FOUND when the org does not exist', async () => {
    db.org.findUnique.mockResolvedValue(null);

    const error = await refusal(() => checkInvitationInto(ORG, undefined, AS_PLATFORM));

    expect(error.code).toBe('ORG_NOT_FOUND');
    expect(error.status).toBe(404);
  });

  it('refuses a suspended org with ORG_NOT_ACTIVE (400)', async () => {
    db.org.findUnique.mockResolvedValue(orgRow({ status: 'SUSPENDED' }));

    const error = await refusal(() => checkInvitationInto(ORG, ORG_ADMIN_ROLE, AS_ADMIN));

    expect(error.code).toBe('ORG_NOT_ACTIVE');
    expect(error.status).toBe(400);
  });

  it.each([[DEFAULT_ORG_ROLE], [undefined], [ORG_ADMIN_ROLE]])(
    'lets an org ADMIN invite role %s into an active org',
    async (role) => {
      db.org.findUnique.mockResolvedValue(orgRow());
      await expect(checkInvitationInto(ORG, role, AS_ADMIN)).resolves.toMatchObject({
        id: ORG,
        status: 'ACTIVE',
      });
    }
  );
});

/**
 * Named-tier grants (t-1123). Real registrations, so the grantable check is
 * the registry's own: `media` and `brand` are held by the grant, `reports`
 * answers with its own holds() and is not grantable.
 */
describe('named-tier grants (t-1123)', () => {
  // Named tiers admit anyone only at multi, so only there is one grantable.
  let previousMode: string;
  beforeEach(async () => {
    const { env } = await import('@/lib/env');
    previousMode = env.TENANCY_MODE;
    env.TENANCY_MODE = 'multi';
    const { registerAdminTier, restoreNamedAdminTiers } = await import('@/lib/auth/admin-tier');
    restoreNamedAdminTiers([]);
    registerAdminTier('media', {});
    registerAdminTier('brand', {});
    registerAdminTier('reports', { holds: () => false });
  });

  afterEach(async () => {
    const { restoreNamedAdminTiers } = await import('@/lib/auth/admin-tier');
    restoreNamedAdminTiers([]);
    const { env } = await import('@/lib/env');
    env.TENANCY_MODE = previousMode as typeof env.TENANCY_MODE;
  });

  describe('setMemberTiers', () => {
    it('refuses every tier at single, where a grant would open nothing', async () => {
      const { env } = await import('@/lib/env');
      env.TENANCY_MODE = 'single';
      db.orgMembership.findUnique.mockResolvedValue({ id: 'm1', role: DEFAULT_ORG_ROLE });

      const error = await refusal(() => setMemberTiers(ORG, OTHER, ['media']));

      expect(error.code).toBe('TIER_NOT_GRANTABLE');
      expect(db.orgMembershipGrant.upsert).not.toHaveBeenCalled();
    });

    it('writes exactly the tiers asked, in registration order, on the membership', async () => {
      db.orgMembership.findUnique.mockResolvedValue({ id: 'm1', role: DEFAULT_ORG_ROLE });

      const record = await setMemberTiers(ORG, OTHER, ['brand', 'media', 'brand']);

      expect(record).toEqual({ orgId: ORG, userId: OTHER, tiers: ['media', 'brand'] });
      expect(db.orgMembershipGrant.upsert).toHaveBeenCalledWith({
        where: { membershipId: 'm1' },
        create: { membershipId: 'm1', tiers: ['media', 'brand'] },
        update: { tiers: ['media', 'brand'] },
      });
      expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
    });

    it('removes the grant for an empty list, and writes none', async () => {
      db.orgMembership.findUnique.mockResolvedValue({ id: 'm1', role: DEFAULT_ORG_ROLE });

      const record = await setMemberTiers(ORG, OTHER, []);

      expect(record.tiers).toEqual([]);
      expect(db.orgMembershipGrant.deleteMany).toHaveBeenCalledWith({
        where: { membershipId: 'm1' },
      });
      expect(db.orgMembershipGrant.upsert).not.toHaveBeenCalled();
    });

    it('refuses a tier that is not registered, or not grantable, naming it, and writes nothing', async () => {
      db.orgMembership.findUnique.mockResolvedValue({ id: 'm1', role: DEFAULT_ORG_ROLE });

      const error = await refusal(() => setMemberTiers(ORG, OTHER, ['media', 'reports', 'nope']));

      expect(error.code).toBe('TIER_NOT_GRANTABLE');
      expect(error.status).toBe(400);
      expect(error.message).toContain('reports, nope');
      expect(db.orgMembershipGrant.upsert).not.toHaveBeenCalled();
      expect(db.orgMembershipGrant.deleteMany).not.toHaveBeenCalled();
    });

    it.each([ORG_ADMIN_ROLE, ORG_OWNER_ROLE])(
      'refuses a grant beside %s, whose role already opens every tier',
      async (role) => {
        db.orgMembership.findUnique.mockResolvedValue({ id: 'm1', role });

        const error = await refusal(() => setMemberTiers(ORG, OTHER, ['media']));

        expect(error.code).toBe('GRANT_NEEDS_MEMBER');
        expect(error.status).toBe(409);
        expect(db.orgMembershipGrant.upsert).not.toHaveBeenCalled();
      }
    );

    it('refuses someone who is not a member (404)', async () => {
      db.orgMembership.findUnique.mockResolvedValue(null);

      const error = await refusal(() => setMemberTiers(ORG, OTHER, ['media']));

      expect(error.code).toBe('NOT_A_MEMBER');
      expect(error.status).toBe(404);
    });

    it('refuses the install org before reading anything', async () => {
      const error = await refusal(() => setMemberTiers(INSTALL_ORG_ID, OTHER, ['media']));

      expect(error.code).toBe('INSTALL_ORG_MEMBERSHIP');
      expect(db.orgMembership.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('changeMemberRole clears the grant when the role leaves MEMBER', () => {
    beforeEach(() => {
      db.orgMembership.update.mockImplementation(({ data }: { data: { role: string } }) =>
        Promise.resolve({
          id: 'm1',
          orgId: ORG,
          userId: OTHER,
          role: data.role,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
      );
    });

    it.each([ORG_ADMIN_ROLE, ORG_OWNER_ROLE])(
      'deletes the grant on a move to %s, in the same transaction',
      async (role) => {
        db.orgMembership.findUnique.mockResolvedValue({ role: DEFAULT_ORG_ROLE });

        await changeMemberRole(ORG, OTHER, role, AS_OWNER);

        expect(db.orgMembershipGrant.deleteMany).toHaveBeenCalledWith({
          where: { membershipId: 'm1' },
        });
        expect(db.$transaction).toHaveBeenCalledTimes(1);
      }
    );

    it('keeps the grant when the role stays MEMBER', async () => {
      db.orgMembership.findUnique.mockResolvedValue({ role: DEFAULT_ORG_ROLE });

      await changeMemberRole(ORG, OTHER, DEFAULT_ORG_ROLE, AS_OWNER);

      expect(db.orgMembershipGrant.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('addMember with tiers', () => {
    beforeEach(() => {
      db.org.findUnique.mockResolvedValue(orgRow());
      db.user.findUnique.mockResolvedValue(human(OTHER));
      db.orgMembership.findUnique.mockResolvedValue(null);
      db.orgMembership.create.mockImplementation(({ data }: { data: object }) =>
        Promise.resolve({ id: 'm1', createdAt: new Date(), updatedAt: new Date(), ...data })
      );
    });

    it('writes the grant with a MEMBER membership', async () => {
      await addMember(ORG, OTHER, DEFAULT_ORG_ROLE, AS_ADMIN, undefined, {
        tiers: ['brand', 'media'],
      });

      expect(db.orgMembershipGrant.upsert).toHaveBeenCalledWith({
        where: { membershipId: 'm1' },
        create: { membershipId: 'm1', tiers: ['media', 'brand'] },
        update: { tiers: ['media', 'brand'] },
      });
    });

    it('refuses tiers asked beside an ADMIN role, writing nothing', async () => {
      const error = await refusal(() =>
        addMember(ORG, OTHER, ORG_ADMIN_ROLE, AS_OWNER, undefined, { tiers: ['media'] })
      );

      expect(error.code).toBe('GRANT_NEEDS_MEMBER');
      expect(db.orgMembership.create).not.toHaveBeenCalled();
      expect(db.orgMembershipGrant.upsert).not.toHaveBeenCalled();
    });

    it('refuses tiers in the install org before reading anything', async () => {
      const error = await refusal(() =>
        addMember(INSTALL_ORG_ID, OTHER, undefined, AS_PLATFORM, undefined, { tiers: ['media'] })
      );

      expect(error.code).toBe('INSTALL_ORG_MEMBERSHIP');
      expect(db.org.findUnique).not.toHaveBeenCalled();
    });

    it('writes no grant when the first-owner bootstrap makes the newcomer OWNER, and says so: tiers [] (t-1126)', async () => {
      db.orgMembership.count.mockResolvedValue(0);

      const membership = await addMember(ORG, OTHER, undefined, AS_OWNER, undefined, {
        tiers: ['media'],
      });

      expect(membership.role).toBe(ORG_OWNER_ROLE);
      expect(membership.tiers).toEqual([]);
      expect(db.orgMembershipGrant.upsert).not.toHaveBeenCalled();
    });

    it('answers the tiers it wrote beside a MEMBER', async () => {
      const membership = await addMember(ORG, OTHER, undefined, AS_ADMIN, undefined, {
        tiers: ['brand', 'media'],
      });

      expect(membership).toMatchObject({ role: DEFAULT_ORG_ROLE, tiers: ['media', 'brand'] });
    });

    it('runs SERIALIZABLE when it writes tiers, so a concurrent role change cannot slip between the role read and the grant (t-1127)', async () => {
      await addMember(ORG, OTHER, DEFAULT_ORG_ROLE, AS_ADMIN, undefined, { tiers: ['media'] });

      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(db.$transaction.mock.calls[0]?.[1]).toEqual({ isolationLevel: 'Serializable' });
    });

    it('re-runs the add when SERIALIZABLE fails it, instead of answering 500', async () => {
      const conflict = new Prisma.PrismaClientKnownRequestError('write conflict', {
        code: 'P2034',
        clientVersion: '7.0.0',
      });
      const run = db.$transaction.getMockImplementation();
      db.$transaction.mockRejectedValueOnce(conflict).mockImplementation(run as never);

      const membership = await addMember(ORG, OTHER, DEFAULT_ORG_ROLE, AS_ADMIN, undefined, {
        tiers: ['media'],
      });

      expect(db.$transaction).toHaveBeenCalledTimes(2);
      expect(membership.tiers).toEqual(['media']);
    });

    it('gives up after three conflicts and passes the last one on', async () => {
      const conflict = new Prisma.PrismaClientKnownRequestError('write conflict', {
        code: 'P2034',
        clientVersion: '7.0.0',
      });
      db.$transaction.mockRejectedValue(conflict);

      await expect(
        addMember(ORG, OTHER, DEFAULT_ORG_ROLE, AS_ADMIN, undefined, { tiers: ['media'] })
      ).rejects.toBe(conflict);
      expect(db.$transaction).toHaveBeenCalledTimes(3);
    });

    it('is logged by its caller, not here as well (t-1128)', async () => {
      const { logger } = await import('@/lib/logging');
      await addMember(ORG, OTHER, DEFAULT_ORG_ROLE, AS_ADMIN, undefined, { tiers: ['media'] });
      expect(logger.info).not.toHaveBeenCalledWith('Org member added', expect.anything());
    });

    it('keeps the default isolation when no tiers are asked', async () => {
      await addMember(ORG, OTHER, DEFAULT_ORG_ROLE, AS_ADMIN);

      expect(db.$transaction.mock.calls[0]?.[1]).toBeUndefined();
    });

    it('refuses a tier that cannot be granted before writing the membership', async () => {
      const error = await refusal(() =>
        addMember(ORG, OTHER, DEFAULT_ORG_ROLE, AS_ADMIN, undefined, { tiers: ['reports'] })
      );

      expect(error.code).toBe('TIER_NOT_GRANTABLE');
      expect(db.orgMembership.create).not.toHaveBeenCalled();
    });
  });
});

describe('addMember over a healed membership (t-1123)', () => {
  beforeEach(() => {
    db.org.findUnique.mockResolvedValue(orgRow());
    db.user.findUnique.mockResolvedValue(human(OTHER));
    db.orgMembership.update.mockImplementation(({ data }: { data: { role: string } }) =>
      Promise.resolve({
        id: 'm1',
        orgId: ORG,
        userId: OTHER,
        role: data.role,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
    );
  });

  const healedAs = (role: string, grant: { tiers: string[] } | null = null) =>
    db.orgMembership.findUnique
      .mockResolvedValueOnce(null) // the ALREADY_MEMBER check, before the heal
      .mockResolvedValueOnce({
        id: 'm1',
        orgId: ORG,
        userId: OTHER,
        role,
        createdAt: new Date(),
        updatedAt: new Date(),
        grant,
      });

  it('a membership healed at ADMIN takes no grant, and answers tiers [] rather than as granted (t-1126)', async () => {
    const { env } = await import('@/lib/env');
    const previousMode = env.TENANCY_MODE;
    env.TENANCY_MODE = 'multi';
    const { registerAdminTier, restoreNamedAdminTiers } = await import('@/lib/auth/admin-tier');
    restoreNamedAdminTiers([]);
    registerAdminTier('media', {});
    onTestFinished(() => {
      restoreNamedAdminTiers([]);
      env.TENANCY_MODE = previousMode;
    });
    healedAs(ORG_ADMIN_ROLE);

    const membership = await addMember(ORG, OTHER, undefined, AS_OWNER, undefined, {
      tiers: ['media'],
    });

    expect(membership.role).toBe(ORG_ADMIN_ROLE);
    expect(membership.tiers).toEqual([]);
    expect(db.orgMembershipGrant.upsert).not.toHaveBeenCalled();
    // The answer carries no `grant` relation, only the tiers.
    expect(membership).not.toHaveProperty('grant');
  });

  it('answers the grant a healed MEMBER already holds when no tiers are asked', async () => {
    healedAs(DEFAULT_ORG_ROLE, { tiers: ['media'] });

    const membership = await addMember(ORG, OTHER, undefined, AS_OWNER);

    expect(membership.tiers).toEqual(['media']);
  });

  it('deletes the grant when the role asked for moves the healed membership off MEMBER', async () => {
    healedAs(DEFAULT_ORG_ROLE);

    await addMember(ORG, OTHER, ORG_ADMIN_ROLE, AS_OWNER);

    expect(db.orgMembership.update).toHaveBeenCalled();
    expect(db.orgMembershipGrant.deleteMany).toHaveBeenCalledWith({
      where: { membershipId: 'm1' },
    });
  });

  it('keeps it when the healed membership stays MEMBER', async () => {
    healedAs(DEFAULT_ORG_ROLE);

    await addMember(ORG, OTHER, DEFAULT_ORG_ROLE, AS_OWNER);

    expect(db.orgMembershipGrant.deleteMany).not.toHaveBeenCalled();
  });
});
