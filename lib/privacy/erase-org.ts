/**
 * Org erasure (§106 t-672) — "delete us" for a customer being offboarded,
 * the org counterpart of `eraseUser()`.
 *
 * One transaction: the pending invitations *into* the org, the `activeOrgId`
 * pointer on every session still acting in it, and the org row itself. The
 * schema does the rest — memberships and the four credential kinds cascade
 * from `Org` (`onDelete: Cascade` on each), so nothing here enumerates them,
 * and a model that joins the org later joins the cascade by declaring the
 * same policy.
 *
 * **Users are never deleted** (ruling a on the feature). The people in an
 * org are not the org's to erase: a member may belong to other orgs, and
 * their account is theirs — deleting it is `eraseUser()`, on their own
 * request or an admin's, with a receipt. So a member left with no
 * membership at all keeps their account; their sessions pointing at the
 * erased org have that pointer cleared (the guard then resolves `null` to
 * the install org at `single`, and refuses with `no-org` at `multi` until
 * they are invited somewhere). At `single`, `activeOrgForSession` gives them
 * the install-org default at their next sign-in; at `multi` it does not
 * (t-836), so they stay refused until someone adds them to an org. The alternatives — cascading
 * the users (erases accounts nobody asked to erase, and other orgs'
 * members with them), or refusing to erase an org with members (makes
 * offboarding a two-step with a manual roster purge) — were both rejected.
 *
 * **The admin audit rows made in the org are kept, still naming it** (t-1005).
 * `AiAdminAuditLog.actingOrgId` has no FK, like `supportOrgId`, so the org
 * delete neither removes those rows nor nulls the column, and nothing here
 * changes them (it adds its own `org.erase` row, below). The log is the
 * vendor's (a system model), and the org is not a data subject. The people
 * on those rows are erased through `eraseUser()`, which nulls `userId`.
 *
 * **The install org is refused** (ruling b): it is the one row that always
 * exists. No receipt is written: the org is not a data subject, and the
 * memberships that go with it are exported to their subjects while they
 * exist, not after.
 *
 * **The database part is all-or-nothing.** A throw inside the transaction
 * rolls the whole erasure back: the org either exists with every row, or is
 * gone with every row.
 *
 * **Subscriptions at the payment provider are cancelled first** (§139
 * t-1094, `lib/billing/erase.ts`), before the transaction, since the billing
 * rows it deletes are the platform's only link to the org's customer. A
 * refusal stops the erasure with nothing deleted.
 *
 * **The storage sweep is not, and runs after the commit** (§109 t-736). The
 * org's objects live under `orgs/{orgId}/` (`lib/storage/org-keys.ts`), and an
 * object store cannot join a database transaction. Deleting first would leave
 * a rolled-back org with its files gone; deleting after leaves, at worst, an
 * erased org with files still on disk, which {@link sweepErasedOrgStorage}
 * clears (a second `eraseOrg` cannot: the org row is gone, so it refuses with
 * `ORG_NOT_FOUND` before reaching the sweep). So the sweep is best-effort, like the avatar sweep in
 * `eraseUser()`: a failure is logged and reported on the result as
 * `storageSwept: false`, never thrown, because the org is already gone and a
 * throw would tell the caller it was not.
 *
 * The sweep reaches only the prefix. Objects uploaded before org prefixes
 * existed (`agent-uploads/{agentId}/…`) name no org, so nothing can say they
 * were this org's, and they stay.
 *
 * **Every erasure is audited here, once** (t-1202, #1368). The
 * `org.erase` admin audit row is written inside the transaction, so it lands
 * only if the org is gone and never for a refusal or a rollback, and no
 * caller writes its own. The actor is a user (the platform admin acting on
 * the customer's request) or a named system job, such as an app's job that
 * erases an org some days after it ends. A system job has no user, so its
 * row has `userId: null` and carries the job's name in `metadata.systemActor`;
 * nothing that expects a user id ever receives a made-up one.
 *
 * @see lib/tenancy/lifecycle.ts — every other org mutation, and why this one is not there
 * @see lib/privacy/export-org.ts — the export that precedes this
 * @see .context/privacy/org-erasure.md — the guide
 */

import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { INVITATION_IDENTIFIER_PREFIX } from '@/lib/utils/invitation-token';
import { OrgLifecycleError } from '@/lib/tenancy/lifecycle';
import { orgKeyPrefix } from '@/lib/storage/org-keys';
import { cancelOrgSubscriptionsAtProvider } from '@/lib/billing/erase';
import { balanceAtErasure } from '@/lib/billing/balance/erasure';
import { forgetSubdomainHost } from '@/lib/tenancy/host-routing';
import { holdNamesOfErasedOrg, liveSubdomainNamesOf } from '@/lib/tenancy/subdomains';
import { adminAuditLogData } from '@/lib/orchestration/audit/admin-audit-logger';

/** The audit action every org erasure is recorded under. */
export const ORG_ERASE_AUDIT_ACTION = 'org.erase';

/**
 * Who is erasing the org (t-1202).
 *
 * - `user`: a person, by their user id. The admin route passes the signed-in
 *   platform admin, with the request's IP for the audit row.
 * - `system`: a job with no user, named so the audit row and the log say
 *   which one, for example `'conquest.org-stage-job'`.
 */
export type OrgErasureActor =
  { kind: 'user'; userId: string; clientIp?: string | null } | { kind: 'system'; name: string };

export interface EraseOrgParams {
  /** Id of the org to erase. */
  orgId: string;
  /** Who is erasing it: a user, or a named system job. Recorded on the audit row. */
  actor: OrgErasureActor;
}

export interface EraseOrgResult {
  erasedAt: Date;
  /** Memberships the cascade removed — how many people this org had. */
  members: number;
  /** Pending invitations into the org that were deleted with it. */
  pendingInvitations: number;
  /** Sessions that were acting in the org and had that pointer cleared. */
  sessionsCleared: number;
  /**
   * Whether the org's storage prefix was deleted after the commit: `true` when
   * the provider reported success, `false` when it did not or threw, `null`
   * when no storage is configured. See the module header.
   */
  storageSwept: boolean | null;
  /**
   * Subscriptions cancelled at the payment provider before anything was
   * deleted (§139 t-1094); 0 when billing is off or the org paid for nothing.
   */
  subscriptionsCancelled: number;
}

/**
 * Permanently erase an org and everything that cascades from it.
 *
 * @throws {OrgLifecycleError} `INSTALL_ORG_IMMUTABLE` for the install org,
 *   `ORG_NOT_FOUND` when no row matches — the same errors the lifecycle
 *   module throws, so the admin route maps all of them one way.
 * @throws {BillingErasureError} when the org may still be paying at a
 *   provider that is not switched on; and whatever the provider throws when
 *   it refuses a cancellation. Either way nothing is deleted.
 */
export async function eraseOrg(params: EraseOrgParams): Promise<EraseOrgResult> {
  const { orgId, actor } = params;
  if (actor.kind === 'system' && actor.name.trim() === '') {
    throw new Error('eraseOrg: a system actor needs a name, so the audit row can say which job');
  }
  const actorForLog = actorLogFields(actor);

  if (orgId === INSTALL_ORG_ID) {
    throw new OrgLifecycleError(
      'INSTALL_ORG_IMMUTABLE',
      'The install organisation cannot be deleted'
    );
  }

  // `Org` is a system model, so this read needs no tenant scope. Asked first
  // so an org that does not exist never reaches the payment provider.
  const exists = await prisma.org.findUnique({ where: { id: orgId }, select: { id: true } });
  if (!exists) throw new OrgLifecycleError('ORG_NOT_FOUND', 'Organisation not found');

  // The audit row's `userId` is a foreign key. A user actor that is not a
  // user would fail that insert at the end of the transaction, after the
  // provider had cancelled the subscriptions, and fail again on every retry.
  // So it is refused here, before anything is touched.
  if (actor.kind === 'user') {
    const user = await prisma.user.findUnique({
      where: { id: actor.userId },
      select: { id: true },
    });
    if (!user) {
      throw new Error(
        'eraseOrg: the acting user does not exist. A job with no user passes { kind: "system", name }.'
      );
    }
  }

  // Before anything is deleted: the billing rows are the only link to the
  // org's customer at the provider, and with them gone it would go on
  // charging. A throw here stops the erasure with nothing deleted.
  const billing = await cancelOrgSubscriptionsAtProvider(orgId);

  // The org's live subdomains stay held for 90 days after it goes (§140
  // t-1136), so old links to them never open another org's pages. Read
  // before the transaction because it runs in the admin's own org, where row
  // isolation would hide this org's names. A name claimed between this read
  // and the commit goes with the org unheld. That is accepted: it was live
  // for less than the erasure took, and the hold exists for names old links
  // point at.
  const liveSubdomains = await liveSubdomainNamesOf(orgId);

  // §144 t-1216: the balance is not refunded by an erasure (a commercial act
  // for the operator, at the provider), so the audit row records what it
  // held. Read before the transaction, as the org, for the reason the names
  // above are. The lots and the ledger are kept, detached (SetNull).
  const balance = await balanceAtErasure(orgId);

  const erase = prisma.$transaction(async (tx) => {
    const org = await tx.org.findUnique({
      where: { id: orgId },
      select: { id: true, name: true, _count: { select: { memberships: true } } },
    });
    if (!org) throw new OrgLifecycleError('ORG_NOT_FOUND', 'Organisation not found');

    const invitations = await tx.verification.deleteMany({
      where: {
        identifier: { startsWith: INVITATION_IDENTIFIER_PREFIX },
        metadata: { path: ['orgId'], equals: orgId },
      },
    });

    // No FK from `session.activeOrgId` (better-auth owns that table's
    // shape), so the pointer is cleared by hand before the row it names goes.
    const sessions = await tx.session.updateMany({
      where: { activeOrgId: orgId },
      data: { activeOrgId: null },
    });

    // Holds are system rows that outlive the org: each live name becomes one,
    // and every hold drops the org's id, so none links back to it.
    await holdNamesOfErasedOrg(tx, orgId, liveSubdomains);

    const counts = {
      members: org._count.memberships,
      pendingInvitations: invitations.count,
      sessionsCleared: sessions.count,
    };

    // In the transaction, so the row lands only with the erasure it records.
    // Before the delete: inside a support session in this org the row is
    // stamped with its grant, which the delete cascades away, and the grant
    // FK then sets the stamp to null as it does on every support row, rather
    // than failing an insert that names a grant already gone. The log is a
    // system model with no FK on `actingOrgId`, so the row outlives the org
    // and still names it.
    await tx.aiAdminAuditLog.create({
      data: adminAuditLogData({
        userId: actor.kind === 'user' ? actor.userId : null,
        action: ORG_ERASE_AUDIT_ACTION,
        entityType: 'org',
        entityId: orgId,
        entityName: org.name,
        actingOrgId: orgId,
        metadata: {
          ...counts,
          subscriptionsCancelled: billing?.cancelled.length ?? 0,
          ...(balance ? { balance } : {}),
          ...(actor.kind === 'system' ? { systemActor: actor.name } : {}),
        },
        clientIp: actor.kind === 'user' ? (actor.clientIp ?? null) : null,
      }),
    });

    // Memberships, credentials and subdomains cascade.
    await tx.org.delete({ where: { id: orgId } });

    return counts;
  });

  let result: Awaited<typeof erase>;
  try {
    result = await erase;
  } catch (error) {
    if (billing && billing.cancelled.length > 0) {
      // The provider cannot join the transaction: the cancellations stand
      // while the org does not. Said loudly, so nobody reads the failure as
      // "nothing happened" (review round 2). Erasing again finishes it.
      logger.error(
        'Org erasure failed after its subscriptions were cancelled at the payment provider; the org still exists without them. Erase it again.',
        error,
        { orgId, ...actorForLog, provider: billing.provider, cancelled: billing.cancelled }
      );
    }
    throw error;
  }

  // After the commit, so a request racing the transaction cannot cache the
  // name's old LIVE row again in this process (§140 t-1138).
  for (const name of liveSubdomains) forgetSubdomainHost(name);

  const erasedAt = new Date();
  const storageSwept = await sweepOrgStorage(orgId);
  logger.info('Org erased', {
    orgId,
    ...actorForLog,
    ...result,
    storageSwept,
    subscriptionsCancelledRefs: billing?.cancelled ?? [],
  });

  return {
    erasedAt,
    ...result,
    storageSwept,
    subscriptionsCancelled: billing?.cancelled.length ?? 0,
  };
}

/**
 * The actor's fields on a log line: `actorUserId` for a user, as before
 * t-1202 so log searches by admin still match, or `systemActor` for a job.
 */
function actorLogFields(actor: OrgErasureActor): { actorUserId: string } | { systemActor: string } {
  return actor.kind === 'user' ? { actorUserId: actor.userId } : { systemActor: actor.name };
}

/**
 * Re-run the storage sweep for an org that has already been erased: after
 * `eraseOrg` reported `storageSwept: false`, or when an upload in flight
 * during the erasure landed after the sweep. Call it from a one-off script
 * or console; there is deliberately no route.
 *
 * Refuses an org that still exists. Deleting a live org's files is not a
 * repair, and erasing the org is what `eraseOrg` is for.
 *
 * @returns the same verdict as `storageSwept`
 * @throws when the org has not been erased
 */
export async function sweepErasedOrgStorage(orgId: string): Promise<boolean | null> {
  const org = await prisma.org.findUnique({ where: { id: orgId }, select: { id: true } });
  if (org) {
    throw new Error(
      'This organisation still exists; erase it with eraseOrg rather than deleting its files'
    );
  }
  const storageSwept = await sweepOrgStorage(orgId);
  logger.info('Erased org storage swept again', { orgId, storageSwept });
  return storageSwept;
}

/**
 * Delete the org's storage prefix. Best-effort: runs after the transaction
 * has committed, so it reports failure instead of throwing (module header).
 */
async function sweepOrgStorage(orgId: string): Promise<boolean | null> {
  // Everything inside the try, the import and the provider lookup included:
  // provider initialisation reads configuration and can throw, and a throw here
  // would reach the caller after the org is already gone. From `client.ts`,
  // not `upload.ts`, which would also load the image pipeline for nothing.
  try {
    const { getStorageClient } = await import('@/lib/storage/client');
    // The org's own client: the unbound one refuses every key under `orgs/`.
    const storage = getStorageClient({ orgId });
    if (!storage) return null;
    const { success } = await storage.deletePrefix(orgKeyPrefix(orgId));
    return success;
  } catch (err) {
    logger.error('Org erased, but deleting its storage prefix failed', err, { orgId });
    return false;
  }
}
