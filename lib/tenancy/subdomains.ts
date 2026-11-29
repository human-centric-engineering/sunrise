/**
 * Org subdomains: claiming, releasing and reclaiming a name, the primary,
 * and platform staff's review, revocation and blocked names (§140 t-1136).
 *
 * Built to `.context/tenancy/domains.md` ("Names" and "Several subdomains
 * per org, one primary"), which is binding. In short:
 *
 * - **A claim runs the name rules in order** and the first that fails
 *   decides: format, the platform's reserved list, the app's reserved names
 *   (`lib/tenancy/subdomain-names.ts`), blocked by staff, held after release,
 *   taken, and last the app's name check. A refusal names its class only.
 *   A check answering `hold` creates the name HELD_FOR_REVIEW.
 * - **The `subdomains` meter is exact and fails closed.** The count and the
 *   insert run in one SERIALIZABLE transaction, retried on a serialisation
 *   conflict; a limit or count that cannot be read refuses. With no limit set
 *   the limit is one (`lib/tenancy/meters.ts`).
 * - **A released name is held for 90 days** ({@link SUBDOMAIN_HOLD_DAYS}).
 *   The org that released it may reclaim it by claiming it again; a name
 *   staff revoked is held with `revoked`, and the org cannot. An org's own
 *   reclaimable holds are capped at its limit, so a release past that is
 *   refused.
 * - **One primary per live org**: the first live name. The org cannot release
 *   its primary while it holds another live name. When staff take the
 *   primary away, the oldest remaining live name becomes primary in the same
 *   transaction and the owners are emailed.
 *
 * **Tenancy.** `OrgSubdomain` is tenant-owned. The org functions run in the
 * caller's scope, which the route has checked is the org the URL names, and
 * read only that org's rows. Two reads must see every org's names: the
 * "taken" probe, which runs under the system scope and answers only yes or
 * no, and the unique index on `name`, which decides two concurrent claims
 * whatever scope each runs in. Holds and blocked names are system models.
 * Platform staff's functions act on any org's name, so they run under the
 * system scope with a stated reason.
 *
 * Who may call each function is the route's and the policy's decision. Every
 * function takes a `now`, so a test can pass a clock.
 *
 * @see lib/tenancy/subdomain-names.ts — the rules that need no database
 * @see prisma/schema/tenancy.prisma — `OrgSubdomain`, `OrgSubdomainHold`, `OrgSubdomainBlockedName`
 */

import { Prisma } from '@prisma/client';

import { APIError } from '@/lib/api/errors';
import { prisma } from '@/lib/db/client';
import { isSerializableConflict } from '@/lib/db/serializable-conflict';
import { isUniqueViolationOn, UNIQUE_CONSTRAINTS } from '@/lib/db/unique-violation';
import { logger } from '@/lib/logging';
import { runAsSystem } from '@/lib/tenancy/context';
import { forgetSubdomainHost } from '@/lib/tenancy/host-routing';
import {
  countSubdomainsForClaim,
  METER_LIMIT_REASON,
  meterLimitMessage,
  subdomainsLimit,
  SUBDOMAINS_METER_KEY,
} from '@/lib/tenancy/meters';
import {
  isValidSubdomainLabel,
  normaliseSubdomainName,
  runSubdomainNameChecks,
  staticNameRefusal,
  SUBDOMAIN_REFUSAL_MESSAGES,
  type SubdomainRefusal,
} from '@/lib/tenancy/subdomain-names';
import { emailOwnersPrimaryRemoved } from '@/lib/tenancy/subdomain-notices';

/** How long a name that stopped being live stays held (spec: 90 days). */
export const SUBDOMAIN_HOLD_DAYS = 90;

/** How many times a write that clashed with a concurrent one is tried in all. */
const SERIALIZABLE_ATTEMPTS = 3;

const DAY_MS = 24 * 60 * 60 * 1000;

/** What a subdomain rule refuses. */
export type SubdomainErrorCode =
  | 'SUBDOMAIN_UNAVAILABLE'
  | 'SUBDOMAIN_LIMIT_REACHED'
  | 'SUBDOMAIN_NOT_FOUND'
  | 'SUBDOMAIN_ALREADY_HELD'
  | 'SUBDOMAIN_NOT_LIVE'
  | 'SUBDOMAIN_NOT_HELD_FOR_REVIEW'
  | 'SUBDOMAIN_PRIMARY_IN_USE'
  | 'SUBDOMAIN_HOLD_LIMIT'
  | 'SUBDOMAIN_NAME_INVALID'
  | 'SUBDOMAIN_ALREADY_BLOCKED'
  | 'SUBDOMAIN_NOT_BLOCKED'
  | 'SUBDOMAIN_HOLD_NOT_FOUND'
  | 'SUBDOMAIN_LIMIT_UNREADABLE'
  | 'SUBDOMAIN_CONFLICT';

const STATUS_FOR: Record<SubdomainErrorCode, number> = {
  SUBDOMAIN_UNAVAILABLE: 409,
  SUBDOMAIN_LIMIT_REACHED: 403,
  SUBDOMAIN_NOT_FOUND: 404,
  SUBDOMAIN_ALREADY_HELD: 409,
  SUBDOMAIN_NOT_LIVE: 409,
  SUBDOMAIN_NOT_HELD_FOR_REVIEW: 409,
  SUBDOMAIN_PRIMARY_IN_USE: 409,
  SUBDOMAIN_HOLD_LIMIT: 409,
  SUBDOMAIN_NAME_INVALID: 400,
  SUBDOMAIN_ALREADY_BLOCKED: 409,
  SUBDOMAIN_NOT_BLOCKED: 404,
  SUBDOMAIN_HOLD_NOT_FOUND: 404,
  SUBDOMAIN_LIMIT_UNREADABLE: 503,
  SUBDOMAIN_CONFLICT: 409,
};

/**
 * A refused subdomain change. An `APIError`, as `SupportGrantError` is, so a
 * route that lets it propagate answers with the right status and `code`.
 */
export class SubdomainError extends APIError {
  declare readonly code: SubdomainErrorCode;

  constructor(code: SubdomainErrorCode, message: string, details?: Record<string, unknown>) {
    super(message, code, STATUS_FOR[code], details);
    this.name = 'SubdomainError';
  }
}

/** A claim refused by a name rule: the class, and nothing about which list matched. */
function refused(reason: SubdomainRefusal): SubdomainError {
  return new SubdomainError('SUBDOMAIN_UNAVAILABLE', SUBDOMAIN_REFUSAL_MESSAGES[reason], {
    reason,
  });
}

/** Whoever is acting: the person the audit and the row record. */
export interface SubdomainActor {
  userId: string;
}

// ── Records ──────────────────────────────────────────────────────────────

/** A subdomain as the API returns it. */
export interface SubdomainRecord {
  id: string;
  orgId: string;
  name: string;
  status: 'LIVE' | 'HELD_FOR_REVIEW';
  primary: boolean;
  liveAt: Date | null;
  createdAt: Date;
  claimedBy: { id: string; name: string | null } | null;
}

const subdomainSelect = {
  id: true,
  orgId: true,
  name: true,
  status: true,
  primaryOrgId: true,
  liveAt: true,
  createdAt: true,
  claimedBy: { select: { id: true, name: true } },
} satisfies Prisma.OrgSubdomainSelect;

type SubdomainRow = Prisma.OrgSubdomainGetPayload<{ select: typeof subdomainSelect }>;

function toRecord({ primaryOrgId, ...row }: SubdomainRow): SubdomainRecord {
  return { ...row, primary: primaryOrgId !== null };
}

/** One of the org's holds as the org sees it. */
export interface SubdomainHoldRecord {
  name: string;
  heldUntil: Date;
  /** Whether the org may take it back: released by it, not revoked by staff. */
  reclaimable: boolean;
}

/** The order a list reads in: primary first, then live, oldest first. */
const listOrder: Prisma.OrgSubdomainOrderByWithRelationInput[] = [
  { primaryOrgId: { sort: 'asc', nulls: 'last' } },
  { status: 'asc' },
  { createdAt: 'asc' },
];

// ── Transactions ─────────────────────────────────────────────────────────

/**
 * Whether a failed transaction clashed with a concurrent one and may simply
 * run again: a serialisation failure, or a collision on an index this
 * module's own reads guard (the org's one primary, a name's one hold), which
 * Postgres can report before it notices the read-write conflict. A collision
 * on a name another org claimed is not one: running again cannot succeed.
 */
function isRetryableClash(error: unknown): boolean {
  return (
    isSerializableConflict(error) ||
    isUniqueViolationOn(error, UNIQUE_CONSTRAINTS.subdomainPrimary) ||
    isUniqueViolationOn(error, UNIQUE_CONSTRAINTS.subdomainHoldName)
  );
}

/**
 * Run `fn` in a SERIALIZABLE transaction, retried when it clashed with a
 * concurrent one ({@link isRetryableClash}). After the last attempt the clash
 * is a 409.
 */
async function serializable<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(fn, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
    } catch (error) {
      if (!isRetryableClash(error)) throw error;
      if (attempt >= SERIALIZABLE_ATTEMPTS) {
        throw new SubdomainError(
          'SUBDOMAIN_CONFLICT',
          'Another change to these names was saved at the same time; try again'
        );
      }
    }
  }
}

/** Run a staff function's work under the system scope, with its reason. */
function asSystem<T>(reason: string, fn: () => Promise<T>): Promise<T> {
  return runAsSystem(`subdomains: ${reason}`, fn);
}

/** The org's `subdomains` limit, or a 503: a limit that cannot be read refuses. */
async function limitOrRefuse(orgId: string): Promise<number> {
  try {
    return await subdomainsLimit(orgId);
  } catch (error) {
    logger.error('subdomains: could not read the org subdomains limit; refused', {
      orgId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new SubdomainError(
      'SUBDOMAIN_LIMIT_UNREADABLE',
      'Your organisation’s subdomain limit could not be checked; try again'
    );
  }
}

function heldUntilFrom(now: Date): Date {
  return new Date(now.getTime() + SUBDOMAIN_HOLD_DAYS * DAY_MS);
}

/** Whether a name is in an unexpired hold. */
function isHeld(hold: { heldUntil: Date } | null, now: Date): hold is { heldUntil: Date } {
  return hold !== null && hold.heldUntil > now;
}

// ── The org's own functions ─────────────────────────────────────────────

/** What the org's list answers. */
export interface OrgSubdomainsView {
  subdomains: SubdomainRecord[];
  /** The org's names in their 90-day hold. */
  holds: SubdomainHoldRecord[];
  /** What counts against the limit: live and held-for-review names, or the
   * app's own count when it registers `subdomains`; `null` when it could not
   * be counted (a claim would be refused). */
  used: number | null;
  /** The org's limit; `null` when it could not be read (a claim would be refused). */
  limit: number | null;
}

/** The org's subdomains, primary first, and its unexpired holds. */
export async function listOrgSubdomains(
  orgId: string,
  now: Date = new Date()
): Promise<OrgSubdomainsView> {
  const [rows, holds, limit, used] = await Promise.all([
    prisma.orgSubdomain.findMany({ where: { orgId }, select: subdomainSelect, orderBy: listOrder }),
    prisma.orgSubdomainHold.findMany({
      where: { orgId, heldUntil: { gt: now } },
      select: { name: true, heldUntil: true, revoked: true },
      orderBy: { heldUntil: 'asc' },
    }),
    subdomainsLimit(orgId).catch(() => null),
    // The count the claim decides on, which is the app's when it registers one.
    countSubdomainsForClaim(orgId, prisma).catch(() => null),
  ]);
  return {
    subdomains: rows.map(toRecord),
    holds: holds.map(({ revoked, ...hold }) => ({ ...hold, reclaimable: !revoked })),
    used,
    limit,
  };
}

/**
 * Whether another org holds a name, live or held for review. The one read
 * here that must see every org's rows, so it runs under the system scope and
 * answers only which of three it is, never the other org.
 */
async function nameHolder(orgId: string, name: string): Promise<'none' | 'own' | 'other'> {
  const row = await asSystem('is a name taken by any org', () =>
    prisma.orgSubdomain.findUnique({ where: { name }, select: { orgId: true } })
  );
  if (!row) return 'none';
  return row.orgId === orgId ? 'own' : 'other';
}

/** What {@link claimSubdomain} answers. */
export interface ClaimResult {
  subdomain: SubdomainRecord;
  /** The org took back a name it had released. */
  reclaimed: boolean;
}

/**
 * Claim a name for the org, or take back one it released inside its hold.
 *
 * The name rules run in the spec's order and the first that fails decides
 * (`SUBDOMAIN_UNAVAILABLE`, with `details.reason` the refusal class). An org
 * at its `subdomains` limit is refused with `SUBDOMAIN_LIMIT_REACHED` (403,
 * `details.reason` {@link METER_LIMIT_REASON}); a limit or count that cannot
 * be read with `SUBDOMAIN_LIMIT_UNREADABLE` (503). A name the org already
 * holds is `SUBDOMAIN_ALREADY_HELD`.
 *
 * Blocked names, holds and the count are read again inside the transaction
 * that inserts, so a block, a hold or another claim committed meanwhile is
 * seen. Of two orgs claiming one name at once, the unique index lets exactly
 * one insert land; the other is told the name is taken.
 */
export async function claimSubdomain(
  orgId: string,
  input: string,
  actor: SubdomainActor,
  now: Date = new Date()
): Promise<ClaimResult> {
  const name = normaliseSubdomainName(input);

  // 1–3: format, the platform's reserved names, the app's.
  const staticRefusal = staticNameRefusal(name);
  if (staticRefusal) throw refused(staticRefusal);

  // 4–6, read once before the app's check so the first failing rule decides,
  // and again in the transaction below.
  const [blocked, hold] = await Promise.all([
    prisma.orgSubdomainBlockedName.findUnique({ where: { name }, select: { id: true } }),
    prisma.orgSubdomainHold.findUnique({ where: { name } }),
  ]);
  if (blocked) throw refused('not_allowed');
  const reclaiming = isHeld(hold, now) && hold.orgId === orgId && !hold.revoked;
  if (isHeld(hold, now) && !reclaiming) throw refused('not_available_yet');
  const holder = await nameHolder(orgId, name);
  if (holder === 'own') {
    throw new SubdomainError('SUBDOMAIN_ALREADY_HELD', 'Your organisation already holds that name');
  }
  if (holder === 'other') throw refused('taken');

  // 7: the app's check. `hold` creates the name awaiting review.
  const verdict = await runSubdomainNameChecks(name, { orgId });
  if (verdict === 'refuse') throw refused('not_allowed');
  const status = verdict === 'hold' ? 'HELD_FOR_REVIEW' : 'LIVE';

  const limit = await limitOrRefuse(orgId);

  let created: { row: SubdomainRow; reclaimed: boolean };
  try {
    created = await serializable(async (tx) => {
      const blockedNow = await tx.orgSubdomainBlockedName.findUnique({
        where: { name },
        select: { id: true },
      });
      if (blockedNow) throw refused('not_allowed');
      const holdNow = await tx.orgSubdomainHold.findUnique({ where: { name } });
      let reclaimed = false;
      if (holdNow) {
        if (isHeld(holdNow, now)) {
          if (holdNow.orgId !== orgId || holdNow.revoked) throw refused('not_available_yet');
          reclaimed = true;
        }
        // Reclaimed, or expired: the hold has done its job either way.
        await tx.orgSubdomainHold.delete({ where: { id: holdNow.id } });
      }

      let used: number;
      try {
        used = await countSubdomainsForClaim(orgId, tx);
      } catch (error) {
        logger.error('subdomains: could not count the org subdomains; refused', {
          orgId,
          error: error instanceof Error ? error.message : String(error),
        });
        throw new SubdomainError(
          'SUBDOMAIN_LIMIT_UNREADABLE',
          'Your organisation’s subdomains could not be counted; try again'
        );
      }
      if (used + 1 > limit) {
        throw new SubdomainError(
          'SUBDOMAIN_LIMIT_REACHED',
          meterLimitMessage({ label: 'Subdomains', limit }),
          { reason: METER_LIMIT_REASON, meter: SUBDOMAINS_METER_KEY, used, limit }
        );
      }

      const live = status === 'LIVE';
      const hasPrimary =
        live &&
        (await tx.orgSubdomain.findFirst({ where: { primaryOrgId: orgId }, select: { id: true } }));
      const row = await tx.orgSubdomain.create({
        data: {
          orgId,
          name,
          status,
          liveAt: live ? now : null,
          primaryOrgId: live && !hasPrimary ? orgId : null,
          claimedById: actor.userId,
        },
        select: subdomainSelect,
      });
      return { row, reclaimed };
    });
  } catch (error) {
    if (isUniqueViolationOn(error, UNIQUE_CONSTRAINTS.subdomainName)) {
      // A claim of the same name committed first: another org's, or this
      // org's own (a double submit), which is not "taken" from its side.
      if ((await nameHolder(orgId, name)) === 'own') {
        throw new SubdomainError(
          'SUBDOMAIN_ALREADY_HELD',
          'Your organisation already holds that name'
        );
      }
      throw refused('taken');
    }
    throw error;
  }

  logger.info('Subdomain claimed', {
    orgId,
    subdomainId: created.row.id,
    status,
    primary: created.row.primaryOrgId !== null,
    reclaimed: created.reclaimed,
    actorUserId: actor.userId,
  });
  // A new live name resolves at once here rather than after a cached 404.
  forgetSubdomainHost(created.row.name);
  return { subdomain: toRecord(created.row), reclaimed: created.reclaimed };
}

/** What {@link releaseSubdomain} answers. */
export interface ReleaseResult {
  name: string;
  /** Until when no other org may claim it; `null` for a name never live, which is freed at once. */
  heldUntil: Date | null;
}

/**
 * Release one of the org's names. A live name is held for
 * {@link SUBDOMAIN_HOLD_DAYS} days, and the org may take it back; a name
 * still awaiting review was never live, so it is freed at once.
 *
 * Refused for the org's primary while it holds another live name
 * (`SUBDOMAIN_PRIMARY_IN_USE`: choose another primary first), and when the
 * hold would give the org more reclaimable holds than its `subdomains` limit
 * (`SUBDOMAIN_HOLD_LIMIT`). An id that is not this org's is not found.
 */
export async function releaseSubdomain(
  orgId: string,
  subdomainId: string,
  actor: SubdomainActor,
  now: Date = new Date()
): Promise<ReleaseResult> {
  const limit = await limitOrRefuse(orgId);
  const result = await serializable(async (tx) => {
    const row = await tx.orgSubdomain.findFirst({
      where: { id: subdomainId, orgId },
      select: { id: true, name: true, status: true, primaryOrgId: true },
    });
    if (!row) throw new SubdomainError('SUBDOMAIN_NOT_FOUND', 'Subdomain not found');

    if (row.status !== 'LIVE') {
      await tx.orgSubdomain.delete({ where: { id: row.id } });
      return { name: row.name, heldUntil: null };
    }

    if (row.primaryOrgId !== null) {
      const otherLive = await tx.orgSubdomain.count({
        where: { orgId, status: 'LIVE', id: { not: row.id } },
      });
      if (otherLive > 0) {
        throw new SubdomainError(
          'SUBDOMAIN_PRIMARY_IN_USE',
          'Choose another primary subdomain before releasing this one'
        );
      }
    }

    const reclaimableHolds = await tx.orgSubdomainHold.count({
      where: { orgId, revoked: false, heldUntil: { gt: now } },
    });
    if (reclaimableHolds + 1 > limit) {
      throw new SubdomainError(
        'SUBDOMAIN_HOLD_LIMIT',
        'Your organisation already holds as many released names as its subdomain limit. Reclaim one, or wait for one to expire.',
        { holds: reclaimableHolds, limit }
      );
    }

    const heldUntil = heldUntilFrom(now);
    await tx.orgSubdomain.delete({ where: { id: row.id } });
    await tx.orgSubdomainHold.upsert({
      where: { name: row.name },
      create: { name: row.name, orgId, revoked: false, heldUntil, createdAt: now },
      update: { orgId, revoked: false, heldUntil, createdAt: now },
    });
    return { name: row.name, heldUntil };
  });

  logger.info('Subdomain released', {
    orgId,
    subdomainId,
    held: result.heldUntil !== null,
    actorUserId: actor.userId,
  });
  // This process stops serving it at once; every other within the TTL.
  forgetSubdomainHost(result.name);
  return result;
}

/**
 * Make one of the org's live names its primary, the host its links use
 * (t-1140). A name awaiting review cannot be primary (`SUBDOMAIN_NOT_LIVE`).
 * Making the primary primary again writes nothing.
 */
export async function setPrimarySubdomain(
  orgId: string,
  subdomainId: string,
  actor: SubdomainActor
): Promise<SubdomainRecord> {
  const row = await serializable(async (tx) => {
    const target = await tx.orgSubdomain.findFirst({
      where: { id: subdomainId, orgId },
      select: subdomainSelect,
    });
    if (!target) throw new SubdomainError('SUBDOMAIN_NOT_FOUND', 'Subdomain not found');
    if (target.status !== 'LIVE') {
      throw new SubdomainError(
        'SUBDOMAIN_NOT_LIVE',
        'A subdomain awaiting review cannot be the primary'
      );
    }
    if (target.primaryOrgId !== null) return target;
    // Cleared first: the unique index allows one primary per org at a time.
    await tx.orgSubdomain.updateMany({
      where: { orgId, primaryOrgId: orgId },
      data: { primaryOrgId: null },
    });
    return tx.orgSubdomain.update({
      where: { id: target.id },
      data: { primaryOrgId: orgId },
      select: subdomainSelect,
    });
  });
  logger.info('Primary subdomain set', { orgId, subdomainId, actorUserId: actor.userId });
  return toRecord(row);
}

// ── Platform staff ──────────────────────────────────────────────────────

/** A subdomain as staff see it: with the org it is for. */
export interface StaffSubdomainRecord extends SubdomainRecord {
  org: { id: string; name: string; slug: string };
}

const staffSelect = {
  ...subdomainSelect,
  org: { select: { id: true, name: true, slug: true } },
} satisfies Prisma.OrgSubdomainSelect;

type StaffRow = Prisma.OrgSubdomainGetPayload<{ select: typeof staffSelect }>;

function toStaffRecord({ org, ...row }: StaffRow): StaffSubdomainRecord {
  return { ...toRecord(row), org };
}

/**
 * Every org's subdomains in one status, oldest first: the review queue by
 * default. With `orgId`, that org's only (its page in the admin, t-1137).
 */
export async function listSubdomainsForStaff(options: {
  status: 'LIVE' | 'HELD_FOR_REVIEW';
  orgId?: string;
  page: number;
  limit: number;
}): Promise<{ subdomains: StaffSubdomainRecord[]; total: number }> {
  return asSystem('staff list every org’s subdomains', async () => {
    const where = {
      status: options.status,
      ...(options.orgId === undefined ? {} : { orgId: options.orgId }),
    };
    const [rows, total] = await Promise.all([
      prisma.orgSubdomain.findMany({
        where,
        select: staffSelect,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        skip: (options.page - 1) * options.limit,
        take: options.limit,
      }),
      prisma.orgSubdomain.count({ where }),
    ]);
    return { subdomains: rows.map(toStaffRecord), total };
  });
}

/**
 * Approve a name awaiting review: it goes live, and becomes the org's
 * primary when the org has none. `SUBDOMAIN_NOT_HELD_FOR_REVIEW` for one
 * that is already live.
 */
export async function approveSubdomain(
  subdomainId: string,
  actor: SubdomainActor,
  now: Date = new Date()
): Promise<StaffSubdomainRecord> {
  const row = await asSystem('staff approve a held name', () =>
    serializable(async (tx) => {
      const target = await tx.orgSubdomain.findUnique({
        where: { id: subdomainId },
        select: { id: true, orgId: true, status: true },
      });
      if (!target) throw new SubdomainError('SUBDOMAIN_NOT_FOUND', 'Subdomain not found');
      if (target.status !== 'HELD_FOR_REVIEW') {
        throw new SubdomainError(
          'SUBDOMAIN_NOT_HELD_FOR_REVIEW',
          'That subdomain is not awaiting review'
        );
      }
      const hasPrimary = await tx.orgSubdomain.findFirst({
        where: { primaryOrgId: target.orgId },
        select: { id: true },
      });
      return tx.orgSubdomain.update({
        where: { id: target.id },
        data: {
          status: 'LIVE',
          liveAt: now,
          primaryOrgId: hasPrimary ? null : target.orgId,
          reviewedById: actor.userId,
          reviewedAt: now,
        },
        select: staffSelect,
      });
    })
  );
  logger.info('Held subdomain approved', {
    orgId: row.org.id,
    subdomainId,
    actorUserId: actor.userId,
  });
  forgetSubdomainHost(row.name);
  return toStaffRecord(row);
}

/**
 * Refuse a name awaiting review. It was never live, so it is freed with no
 * hold. `SUBDOMAIN_NOT_HELD_FOR_REVIEW` for a live one: revoke that instead.
 */
export async function refuseSubdomain(
  subdomainId: string,
  actor: SubdomainActor
): Promise<{ name: string; orgId: string }> {
  const row = await asSystem('staff refuse a held name', () =>
    serializable(async (tx) => {
      const target = await tx.orgSubdomain.findUnique({
        where: { id: subdomainId },
        select: { id: true, name: true, orgId: true, status: true },
      });
      if (!target) throw new SubdomainError('SUBDOMAIN_NOT_FOUND', 'Subdomain not found');
      if (target.status !== 'HELD_FOR_REVIEW') {
        throw new SubdomainError(
          'SUBDOMAIN_NOT_HELD_FOR_REVIEW',
          'That subdomain is live; revoke it instead'
        );
      }
      await tx.orgSubdomain.delete({ where: { id: target.id } });
      return target;
    })
  );
  logger.info('Held subdomain refused', {
    orgId: row.orgId,
    subdomainId,
    actorUserId: actor.userId,
  });
  forgetSubdomainHost(row.name);
  return { name: row.name, orgId: row.orgId };
}

/** What taking a name from an org did. */
export interface TakenAway {
  subdomainId: string;
  name: string;
  orgId: string;
  /** Whether it was live, and so is now held, revoked. */
  wasLive: boolean;
  wasPrimary: boolean;
  /** The name that became primary in its place, if any. */
  newPrimary: string | null;
}

/**
 * Take a name from its org inside a staff transaction. A live name is held
 * as revoked, so the org cannot reclaim it; one awaiting review is freed, as
 * a refusal frees it. When it was the primary, the org's oldest remaining
 * live name becomes primary in the same transaction.
 */
async function takeAway(
  tx: Prisma.TransactionClient,
  row: { id: string; name: string; orgId: string; status: string; primaryOrgId: string | null },
  now: Date
): Promise<TakenAway> {
  const wasLive = row.status === 'LIVE';
  const wasPrimary = row.primaryOrgId !== null;
  await tx.orgSubdomain.delete({ where: { id: row.id } });
  if (wasLive) {
    const heldUntil = heldUntilFrom(now);
    await tx.orgSubdomainHold.upsert({
      where: { name: row.name },
      create: { name: row.name, orgId: row.orgId, revoked: true, heldUntil, createdAt: now },
      update: { orgId: row.orgId, revoked: true, heldUntil, createdAt: now },
    });
  }
  let newPrimary: string | null = null;
  if (wasPrimary) {
    const next = await tx.orgSubdomain.findFirst({
      where: { orgId: row.orgId, status: 'LIVE' },
      orderBy: [{ liveAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true },
    });
    if (next) {
      await tx.orgSubdomain.update({ where: { id: next.id }, data: { primaryOrgId: row.orgId } });
      newPrimary = next.name;
    }
  }
  return { subdomainId: row.id, name: row.name, orgId: row.orgId, wasLive, wasPrimary, newPrimary };
}

const takeAwaySelect = {
  id: true,
  name: true,
  orgId: true,
  status: true,
  primaryOrgId: true,
} as const;

/** Tell the org's owners their primary was taken away. Never throws. */
async function tellOwners(taken: TakenAway): Promise<void> {
  if (!taken.wasPrimary) return;
  try {
    await emailOwnersPrimaryRemoved(taken);
  } catch (error) {
    logger.error('subdomains: could not tell the owners their primary was removed', {
      orgId: taken.orgId,
      subdomainId: taken.subdomainId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Revoke a name from its org: platform staff overriding the org. A live
 * name is held for {@link SUBDOMAIN_HOLD_DAYS} days as revoked, which the
 * org cannot reclaim; a name awaiting review is freed. Revoking the primary
 * promotes the oldest remaining live name and emails the owners.
 */
export async function revokeSubdomain(
  subdomainId: string,
  actor: SubdomainActor,
  now: Date = new Date()
): Promise<TakenAway> {
  const taken = await asSystem('staff revoke a name from an org', () =>
    serializable(async (tx) => {
      const row = await tx.orgSubdomain.findUnique({
        where: { id: subdomainId },
        select: takeAwaySelect,
      });
      if (!row) throw new SubdomainError('SUBDOMAIN_NOT_FOUND', 'Subdomain not found');
      return takeAway(tx, row, now);
    })
  );
  logger.info('Subdomain revoked', { ...taken, actorUserId: actor.userId });
  forgetSubdomainHost(taken.name);
  await tellOwners(taken);
  return taken;
}

/** A blocked name as staff see it. */
export interface BlockedNameRecord {
  id: string;
  name: string;
  reason: string;
  createdAt: Date;
  blockedBy: { id: string; name: string | null } | null;
}

const blockedSelect = {
  id: true,
  name: true,
  reason: true,
  createdAt: true,
  blockedBy: { select: { id: true, name: true } },
} satisfies Prisma.OrgSubdomainBlockedNameSelect;

/** Every blocked name, alphabetically. */
export function listBlockedSubdomainNames(): Promise<BlockedNameRecord[]> {
  return prisma.orgSubdomainBlockedName.findMany({
    select: blockedSelect,
    orderBy: { name: 'asc' },
  });
}

/**
 * Block a name from every org. An org that holds it has it taken away in
 * the same transaction, as a revocation does. A name that is not a valid
 * label could never be claimed, so it is refused (`SUBDOMAIN_NAME_INVALID`).
 */
export async function blockSubdomainName(
  input: string,
  reason: string,
  actor: SubdomainActor,
  now: Date = new Date()
): Promise<{ blocked: BlockedNameRecord; takenAway: TakenAway | null }> {
  const name = normaliseSubdomainName(input);
  if (!isValidSubdomainLabel(name)) {
    throw new SubdomainError('SUBDOMAIN_NAME_INVALID', 'That is not a name an org could claim');
  }
  let result: { blocked: BlockedNameRecord; takenAway: TakenAway | null };
  try {
    result = await asSystem('staff block a name', () =>
      serializable(async (tx) => {
        const blocked = await tx.orgSubdomainBlockedName.create({
          data: { name, reason, blockedById: actor.userId },
          select: blockedSelect,
        });
        const row = await tx.orgSubdomain.findUnique({ where: { name }, select: takeAwaySelect });
        return { blocked, takenAway: row ? await takeAway(tx, row, now) : null };
      })
    );
  } catch (error) {
    if (isUniqueViolationOn(error, UNIQUE_CONSTRAINTS.subdomainBlockedName)) {
      throw new SubdomainError('SUBDOMAIN_ALREADY_BLOCKED', 'That name is already blocked');
    }
    throw error;
  }
  logger.info('Subdomain name blocked', {
    blockedNameId: result.blocked.id,
    takenAway: result.takenAway,
    actorUserId: actor.userId,
  });
  if (result.takenAway) {
    forgetSubdomainHost(result.takenAway.name);
    await tellOwners(result.takenAway);
  }
  return result;
}

/** Unblock a name. It is then claimable, subject to every other rule. */
export async function unblockSubdomainName(
  input: string,
  actor: SubdomainActor
): Promise<{ name: string }> {
  const name = normaliseSubdomainName(input);
  const { count } = await prisma.orgSubdomainBlockedName.deleteMany({ where: { name } });
  if (count === 0) throw new SubdomainError('SUBDOMAIN_NOT_BLOCKED', 'That name is not blocked');
  logger.info('Subdomain name unblocked', { actorUserId: actor.userId });
  return { name };
}

/**
 * Clear a name's hold, so it is free at once: staff returning a revoked
 * name, or freeing an org's reclaimable hold so it may release another.
 */
export async function clearSubdomainHold(
  input: string,
  actor: SubdomainActor
): Promise<{ name: string; orgId: string | null; revoked: boolean }> {
  const name = normaliseSubdomainName(input);
  const hold = await prisma.orgSubdomainHold.findUnique({
    where: { name },
    select: { id: true, orgId: true, revoked: true },
  });
  if (!hold) throw new SubdomainError('SUBDOMAIN_HOLD_NOT_FOUND', 'That name is not held');
  await prisma.orgSubdomainHold.deleteMany({ where: { id: hold.id } });
  logger.info('Subdomain hold cleared', {
    orgId: hold.orgId,
    revoked: hold.revoked,
    actorUserId: actor.userId,
  });
  return { name, orgId: hold.orgId, revoked: hold.revoked };
}

// ── Org erasure ─────────────────────────────────────────────────────────

/**
 * The org's live names, read for `eraseOrg()` before its transaction: each
 * becomes a hold with no org id, so the name stays held for 90 days without
 * linking it to the erased org. Read under the system scope because the
 * erasure runs in the platform admin's own org.
 */
export function liveSubdomainNamesOf(orgId: string): Promise<string[]> {
  return asSystem('org erasure reads the names it will hold', async () => {
    const rows = await prisma.orgSubdomain.findMany({
      where: { orgId, status: 'LIVE' },
      select: { name: true },
    });
    return rows.map((row) => row.name);
  });
}

/**
 * Inside `eraseOrg()`'s transaction: hold each of the org's live names with
 * no org id, and clear the org id from the holds it already has. The
 * subdomain rows themselves go with the org (cascade).
 */
export async function holdNamesOfErasedOrg(
  tx: Pick<Prisma.TransactionClient, 'orgSubdomainHold'>,
  orgId: string,
  liveNames: readonly string[],
  now: Date = new Date()
): Promise<{ held: number; cleared: number }> {
  const heldUntil = heldUntilFrom(now);
  const cleared = await tx.orgSubdomainHold.updateMany({
    where: { orgId },
    data: { orgId: null },
  });
  for (const name of liveNames) {
    await tx.orgSubdomainHold.upsert({
      where: { name },
      create: { name, orgId: null, revoked: false, heldUntil, createdAt: now },
      update: { orgId: null, revoked: false, heldUntil, createdAt: now },
    });
    // Before the commit, so a read in between can cache the name once more;
    // the TTL bounds that, as it bounds every other process.
    forgetSubdomainHost(name);
  }
  return { held: liveNames.length, cleared: cleared.count };
}
