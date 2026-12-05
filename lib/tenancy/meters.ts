/**
 * Meters: counting what an org uses, and refusing past a limit (§135 t-1035).
 *
 * §110 could cap an org's AI spend and nothing else. An app with plans has to
 * cap what only it can count (conversations a month, questionnaires, people),
 * and without this each app would build its own count and its own store of
 * limits. Here the platform owns the mechanism and the app owns every
 * interpretation:
 *
 * - **What counts** is the app's `count` (`registerMeter()` in
 *   `lib/tenancy/entitlements.ts`, called from `lib/app/entitlements.ts`).
 * - **Over which window** is the app's `period`: a UTC month, a standing
 *   count, or a window the app works out per org (a billing cycle).
 * - **The limit** is per org, set by platform staff (`PATCH
 *   /api/v1/admin/orgs/[id]/meters`) or the app's own billing code
 *   (`writeOrgMeterLimits()`), stored at `Org.settings.quotas.meters`.
 * - **What a refusal does** is the app's call: {@link checkMeterQuota}
 *   answers the question and changes nothing.
 *
 * **Seats are the platform's own meter**, because the platform owns the ways
 * a person joins an org: members who are not platform staff, plus open
 * invitations into it. The platform refuses a seat where one is made, issuing
 * an invitation and adding a member directly; joining by an invitation takes
 * up the seat it already held. An app that reads a seat differently (one role
 * only, say) registers `seats` with its own count, which replaces this one
 * everywhere, the platform's own refusals included, and keeps the two rules
 * those refusals rest on: **an open invitation counts as the member it
 * becomes**, so accepting it does not change the count, and **platform staff
 * take no seat** (`invitationTakesSeat()` and `countSeats()` are the
 * platform's reading of both).
 *
 * **Subdomains are the platform's other meter** (§140 t-1136): the names an
 * org holds on the install's parent domain, live or held for review. Two
 * rules make it unlike every other meter, and stay the platform's even when
 * an app registers `subdomains` with its own count: **with no limit set the
 * limit is one** ({@link SUBDOMAINS_DEFAULT_LIMIT}), because a self-serve org
 * must not take many names, and **the claim is exact and fails closed**: the
 * count and the claim run in one SERIALIZABLE transaction in
 * `lib/tenancy/subdomains.ts`, and a count or limit that cannot be read
 * refuses. Names are scarce and unique; a usage cap is neither.
 *
 * **Fails open, and says so in the log.** A count that throws, a window that
 * cannot be worked out, or a limit that cannot be read answers allowed: a
 * broken meter must not stop an org working, and §110's AI budget still
 * bounds what it can spend. With nothing registered and no limit set nothing
 * is counted and nothing is refused.
 *
 * **Tenancy posture:** stateless; nothing is cached. The limits are on `Org`
 * and the seats count reads `OrgMembership` and `Verification`, all system
 * models, filtered on the org id. A meter's `count` and `period` run as the
 * org being counted (`runAsOrg`) and across its owners (`runAcrossOwners`),
 * whoever asks: platform staff on the admin page are in their own org, and an
 * org's member would otherwise count only their own rows of an org-wide total.
 *
 * **Not atomic.** A check and the write it allows are separate, so requests
 * racing at the limit can each be allowed and pass it by as many as raced. A
 * limit is a plan's cap, not an invariant: the next check refuses.
 *
 * @see lib/tenancy/entitlements.ts — `registerMeter()` and the registry
 * @see lib/tenancy/org-settings.ts — the stored limits
 * @see .context/tenancy/entitlements.md
 */

import type { PrismaClient } from '@prisma/client';

import { APIError, ErrorCodes } from '@/lib/api/errors';
import { PLATFORM_ADMIN_ROLE } from '@/lib/auth/roles';
import { runAcrossOwners } from '@/lib/auth/subject-context';
import { prisma } from '@/lib/db/client';
import { englishOnlyTranslator } from '@/lib/i18n/english-only';
import { logger } from '@/lib/logging';
import {
  entitlementSwitchesFailed,
  registeredMeters,
  type MeterPeriod,
  type MeterWindow,
  type RegisteredMeter,
} from '@/lib/tenancy/entitlements';
import { countNonStaffMembers, isPlatformStaff } from '@/lib/tenancy/membership';
import { runAsOrg } from '@/lib/tenancy/context';
import { loadOrgMeterLimits } from '@/lib/tenancy/org-settings';
import { INVITATION_IDENTIFIER_PREFIX, invitationOrgSlot } from '@/lib/utils/invitation-token';
import { parseInvitationMetadata, type InvitationMetadata } from '@/lib/validations/admin';

/** The platform's own meter: the people in an org, and those invited into it. */
export const SEATS_METER_KEY = 'seats';

/** The platform's own meter: the org's subdomains, live or held for review (§140). */
export const SUBDOMAINS_METER_KEY = 'subdomains';

/** An org's `subdomains` limit when none is set (owner ruling, §140). */
export const SUBDOMAINS_DEFAULT_LIMIT = 1;

/**
 * The limit a meter has when none is set: {@link SUBDOMAINS_DEFAULT_LIMIT}
 * for `subdomains`, whoever counts it, and none (`undefined`) for every other
 * meter. Every reader of a limit applies it, so the admin page, the billing
 * summary, {@link checkMeterQuota} and the claim all read the same number.
 */
export function defaultMeterLimit(key: string): number | undefined {
  return key === SUBDOMAINS_METER_KEY ? SUBDOMAINS_DEFAULT_LIMIT : undefined;
}

/**
 * `details.reason` on a refusal for a meter at its limit, so a client can
 * tell it from any other 403. The platform's seats refusal carries it; an app
 * refusing on its own meter may use it too.
 */
export const METER_LIMIT_REASON = 'meter_limit_reached';

/** A meter as this module answers for it: an app's, or the platform's seats. */
export interface Meter extends RegisteredMeter {
  /** The platform's own count, rather than one an app registered. */
  core: boolean;
}

/** What {@link checkMeterQuota} answers. */
export interface MeterQuotaCheck {
  /** Whether the org may add what was asked about. */
  allowed: boolean;
  /** How many the org has within the window; `null` when nothing was counted. */
  used: number | null;
  /** The org's limit; `null` when it has none, so nothing was counted. */
  limit: number | null;
  /** The meter's label, for a refusal to name it; the key when it is unknown. */
  label: string;
  /** The window counted within; `null` when nothing was counted. */
  window: MeterWindow | null;
}

/*
 * The platform's own meters. Each description is an English-only catalogue
 * string (#1450) an app may reword, so it is a getter, read when the meter is
 * shown: the catalogue is not read at import, and an override registered
 * later must still reach it. The objects themselves are made once.
 */

/** The platform's own seats count, used unless the app registers `seats`. */
const CORE_SEATS: Meter = Object.freeze({
  key: SEATS_METER_KEY,
  label: 'Seats',
  get description(): string {
    return englishOnlyTranslator('englishOnly.api.meters')('seatsDescription');
  },
  period: 'standing' as const,
  count: ({ orgId }: { orgId: string }) => countSeats(orgId),
  core: true,
});

/** The platform's own subdomains count, used unless the app registers `subdomains`. */
const CORE_SUBDOMAINS: Meter = Object.freeze({
  key: SUBDOMAINS_METER_KEY,
  label: 'Subdomains',
  get description(): string {
    return englishOnlyTranslator('englishOnly.api.meters')('subdomainsDescription', {
      limit: String(SUBDOMAINS_DEFAULT_LIMIT),
    });
  },
  period: 'standing' as const,
  count: ({ orgId }: { orgId: string }) => countSubdomains(orgId),
  core: true,
});

/** The platform's meters, in the order they are listed. */
const CORE_METERS: readonly Meter[] = [CORE_SEATS, CORE_SUBDOMAINS];

/**
 * Every meter, the platform's own first (seats, then subdomains), each the
 * app's if it registers that key, else the platform's; then the app's others.
 * On vanilla Sunrise that is seats and subdomains.
 */
export function allMeters(): readonly Meter[] {
  const appMeters = registeredMeters();
  const coreKeys = new Set(CORE_METERS.map((m) => m.key));
  return [
    ...CORE_METERS.map((core) => {
      const app = appMeters.find((m) => m.key === core.key);
      return app ? { ...app, core: false } : core;
    }),
    ...appMeters.filter((m) => !coreKeys.has(m.key)).map((m) => ({ ...m, core: false })),
  ];
}

/**
 * The org's subdomains, live or held for review: the platform's count for
 * the `subdomains` meter. Runs in the caller's scope; the claim passes its
 * transaction, so the count is the one the claim is decided on.
 */
export function countSubdomains(
  orgId: string,
  db: Pick<PrismaClient, 'orgSubdomain'> = prisma
): Promise<number> {
  return db.orgSubdomain.count({ where: { orgId } });
}

/**
 * The org's `subdomains` limit: the one staff or billing set, else
 * {@link SUBDOMAINS_DEFAULT_LIMIT}. **Throws** when the limits cannot be read
 * or the org does not exist, unlike {@link checkMeterQuota}: the claim and
 * the release it bounds fail closed.
 */
export async function subdomainsLimit(orgId: string): Promise<number> {
  const limits = await loadOrgMeterLimits(orgId);
  if (limits === null) throw new Error(`No org ${orgId} to read a subdomains limit for`);
  return limits[SUBDOMAINS_METER_KEY] ?? SUBDOMAINS_DEFAULT_LIMIT;
}

/**
 * The org's subdomains count as the claim decides on it, inside `db` (the
 * claim's transaction): the platform's count, or the app's when it registers
 * `subdomains`. Throws as the app's count does; the claim then refuses.
 */
export async function countSubdomainsForClaim(
  orgId: string,
  db: Pick<PrismaClient, 'orgSubdomain'>
): Promise<number> {
  const meter = meterOf(SUBDOMAINS_METER_KEY);
  if (!meter || meter.core) return countSubdomains(orgId, db);
  // An app's count reads through its own client, so the transaction does not
  // bind it: its exactness is the app's.
  return countMeterWithin(orgId, SUBDOMAINS_METER_KEY, { from: new Date(0), to: new Date() });
}

/** One meter by key, or `undefined` for a key nothing registers. */
export function meterOf(key: string): Meter | undefined {
  return allMeters().find((m) => m.key === key);
}

/**
 * Does this invitation, read from its metadata, take a seat in the org? Only
 * one into that org (no org, or the install org's id, is the install org's),
 * and not one granting the platform `ADMIN` role, which makes staff. One whose
 * metadata cannot be read cannot be accepted, so it takes none. Who the
 * address already belongs to is {@link countSeats}'s question.
 */
export function invitationTakesSeat(metadata: InvitationMetadata | null, orgId: string): boolean {
  return (
    metadata !== null &&
    metadata.role !== PLATFORM_ADMIN_ROLE &&
    invitationOrgSlot(metadata.orgId) === invitationOrgSlot(orgId)
  );
}

/**
 * Members who are not platform staff (support entering an org does not take
 * one of its seats), plus unexpired invitations into the org that take one
 * ({@link invitationTakesSeat}). An invitation for an address that is already
 * a member, or already platform staff, takes none: the person is counted, or
 * not, once.
 */
export async function countSeats(
  orgId: string,
  db: Pick<PrismaClient, 'orgMembership' | 'verification' | 'user'> = prisma
): Promise<number> {
  const slot = invitationOrgSlot(orgId);
  const pending = await db.verification.findMany({
    where: {
      identifier: { startsWith: INVITATION_IDENTIFIER_PREFIX },
      expiresAt: { gt: new Date() },
      // The install org's invitations may not name it, which a JSON filter
      // cannot match, so they are all read and sorted below. A platform's
      // own pending invitations are few.
      ...(slot === null ? {} : { metadata: { path: ['orgId'], equals: orgId } }),
    },
    select: { identifier: true, metadata: true },
  });
  const invitedEmails = pending
    .filter((row) => invitationTakesSeat(parseInvitationMetadata(row.metadata), orgId))
    .map((row) => row.identifier.slice(INVITATION_IDENTIFIER_PREFIX.length));
  let invitations = invitedEmails.length;
  if (invitations > 0) {
    const accounts = await db.user.findMany({
      where: { email: { in: invitedEmails } },
      select: {
        email: true,
        role: true,
        accountType: true,
        orgMemberships: { where: { orgId }, select: { id: true } },
      },
    });
    const seated = new Set(
      accounts
        .filter((user) => isPlatformStaff(user) || user.orgMemberships.length > 0)
        .map((user) => user.email)
    );
    invitations = invitedEmails.filter((email) => !seated.has(email)).length;
  }
  return (await countNonStaffMembers(orgId, db)) + invitations;
}

/**
 * The window a meter counts within for one org at `now`. Throws when an
 * app's window function throws or answers something that is not a window;
 * the callers here catch it and read the meter as allowed.
 */
export async function meterWindow(
  period: MeterPeriod,
  orgId: string,
  now: Date = new Date()
): Promise<MeterWindow> {
  if (period === 'standing') return { from: null, to: null };
  if (period === 'month') {
    return {
      from: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
      to: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
    };
  }
  const window: unknown = await period({ orgId, now });
  if (!isWindow(window)) {
    throw new Error(
      'The meter window function did not return { from, to } as dates, from before to'
    );
  }
  return window;
}

function isWindow(value: unknown): value is MeterWindow {
  if (typeof value !== 'object' || value === null) return false;
  const { from, to } = value as Record<string, unknown>;
  return (
    from instanceof Date &&
    to instanceof Date &&
    !Number.isNaN(from.getTime()) &&
    !Number.isNaN(to.getTime()) &&
    from < to
  );
}

/**
 * One meter's count for one org: its window and how many. Throws as the app's
 * code does. Runs as that org and across its owners, whoever is asking (see
 * the module's tenancy posture).
 */
function countIn(
  meter: Meter,
  orgId: string,
  now: Date
): Promise<{ used: number; window: MeterWindow }> {
  return runAcrossOwners("meters: an org's usage is counted across all its members", () =>
    runAsOrg(orgId, () => countAsOrg(meter, orgId, now))
  );
}

async function countAsOrg(
  meter: Meter,
  orgId: string,
  now: Date
): Promise<{ used: number; window: MeterWindow }> {
  const window = await meterWindow(meter.period, orgId, now);
  return { used: await countWithin(meter, orgId, window), window };
}

async function countWithin(meter: Meter, orgId: string, window: MeterWindow): Promise<number> {
  const used: unknown = await meter.count({ orgId, from: window.from, to: window.to });
  if (typeof used !== 'number' || !Number.isInteger(used) || used < 0) {
    throw new Error(
      `The count answered ${JSON.stringify(used)}, not a whole number of zero or more`
    );
  }
  return used;
}

/**
 * One meter's count for one org within a window the caller names, rather
 * than the meter's own `period`: billing counts a provider's billing period
 * (§139 t-1097). A standing meter has no window, so it is counted as it is
 * now, whatever the window. Runs as that org and across its owners, as every
 * count here does. Throws when nothing registers the meter, or as the app's
 * count does; unlike {@link checkMeterQuota} it does not fail open, because a
 * bill must not be built on a count that failed.
 */
export function countMeterWithin(
  orgId: string,
  key: string,
  window: { from: Date; to: Date }
): Promise<number> {
  const meter = meterOf(key);
  if (!meter) return Promise.reject(new Error(`No meter "${key}" is registered`));
  const counted: MeterWindow =
    meter.period === 'standing' ? { from: null, to: null } : { from: window.from, to: window.to };
  return runAcrossOwners("meters: an org's usage is counted across all its members", () =>
    runAsOrg(orgId, () => countWithin(meter, orgId, counted))
  );
}

/**
 * May this org add `adding` more (default one) to a meter without passing its
 * limit? The app calls it wherever it refuses, and decides what a refusal
 * does; this changes nothing.
 *
 * Allowed, without counting, when the org has no limit for the meter.
 * Refused when what is counted within the window, plus `adding`, would pass
 * the limit; `adding: 0` asks whether the org is within it now. A meter
 * nothing registers, a count that throws or answers nonsense, a window that
 * cannot be worked out, and a limit that cannot be read all answer allowed,
 * and are logged. Never throws.
 */
export async function checkMeterQuota(
  orgId: string,
  key: string,
  options: { adding?: number; now?: Date } = {}
): Promise<MeterQuotaCheck> {
  const adding = options.adding ?? 1;
  const now = options.now ?? new Date();
  const meter = meterOf(key);
  if (!meter) {
    logger.warn('meters: checked a meter nothing registers; allowed', {
      orgId,
      key,
      registrationFailed: entitlementSwitchesFailed(),
    });
    return { allowed: true, used: null, limit: null, label: key, window: null };
  }
  const open = { allowed: true, used: null, limit: null, label: meter.label, window: null };
  if (!Number.isInteger(adding) || adding < 0) {
    logger.warn('meters: asked to add something that is not a whole number; allowed', {
      orgId,
      key,
      adding,
    });
    return open;
  }
  let limit: number | undefined;
  try {
    limit = (await loadOrgMeterLimits(orgId))?.[key] ?? defaultMeterLimit(key);
  } catch (error) {
    logger.error("meters: could not read an org's meter limits; allowed", {
      orgId,
      key,
      error: error instanceof Error ? error.message : String(error),
    });
    return open;
  }
  if (limit === undefined) return open;
  try {
    const { used, window } = await countIn(meter, orgId, now);
    return { allowed: used + adding <= limit, used, limit, label: meter.label, window };
  } catch (error) {
    logger.error('meters: a meter could not be counted; allowed', {
      orgId,
      key,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ...open, limit };
  }
}

/**
 * What a refusal for a meter at its limit says: the meter by its label, the
 * limit, and who can change it. Apps refusing on their own meters may use it
 * so every refusal reads the same.
 */
export function meterLimitMessage(check: Pick<MeterQuotaCheck, 'label' | 'limit'>): string {
  // English-only (#1450): API text stays English, catalogued so an app can
  // reword the tenant. The limit is a plain argument, which ICU prints as written.
  return englishOnlyTranslator('englishOnly.api.meters')('limitReached', {
    limit: String(check.limit ?? 0),
    label: check.label,
  });
}

/**
 * Refuse a new seat in an org at its seats limit: the check the org's own
 * invitation route makes before issuing one, and `addMember()` before adding
 * one. Throws a 403 whose `details.reason` is {@link METER_LIMIT_REASON}.
 *
 * **Platform staff are not refused** (`platformAdmin`): the vendor setting an
 * org up, or putting one right, must not be stopped by the limit it sold.
 * The platform's own invite route does not call this for the same reason.
 * With no seats limit set nothing is counted.
 *
 * **A seat already counted** is let in: an accepted invitation (`seatHeld`)
 * was counted when it was issued, and `alreadyHeld` asks whether the person
 * holds an open one now. Either lets them in, even past a limit lowered
 * since, because taking up a seat already counted does not raise the count.
 * That holds for an app's `seats` too, which counts an open invitation as the
 * member it becomes (the module's seats rules). `alreadyHeld` is asked
 * lazily, only when the new seat would be refused, so an org with room, or
 * no limit, pays nothing for it.
 */
export async function refuseOverSeatsLimit(
  orgId: string,
  actor: { platformAdmin: boolean },
  options: { seatHeld?: boolean; alreadyHeld?: () => Promise<boolean> } = {}
): Promise<void> {
  if (actor.platformAdmin || options.seatHeld) return;
  const check = await checkMeterQuota(orgId, SEATS_METER_KEY);
  if (check.allowed) return;
  // A held seat is already in the count, so taking it up never raises it:
  // allowed even past a lowered limit, as accepting that invitation is.
  if (options.alreadyHeld && (await options.alreadyHeld())) return;
  logger.info('meters: refused a seat over the org seats limit', {
    orgId,
    used: check.used,
    limit: check.limit,
  });
  throw new APIError(meterLimitMessage(check), ErrorCodes.FORBIDDEN, 403, {
    reason: METER_LIMIT_REASON,
    meter: SEATS_METER_KEY,
    used: check.used,
    limit: check.limit,
  });
}

/** One meter's usage for one org, as the admin page shows it. */
export interface MeterUsage {
  key: string;
  label: string;
  description: string;
  /** `'custom'` for a window the app works out. */
  period: 'month' | 'standing' | 'custom';
  core: boolean;
  limit: number | null;
  /** `null` when it could not be counted. */
  used: number | null;
  window: MeterWindow | null;
  countFailed: boolean;
}

/**
 * Every meter's usage and limit for one org, counted whether or not a limit
 * is set, for the admin page. A meter that cannot be counted says so
 * (`countFailed`) and is logged. Limits stored for keys nothing registers
 * are returned apart, so the page can say they are kept.
 */
export async function loadOrgMeterUsage(
  orgId: string,
  now: Date = new Date()
): Promise<{ meters: MeterUsage[]; unregistered: Record<string, number> } | null> {
  const limits = await loadOrgMeterLimits(orgId);
  if (limits === null) return null;
  const meters = allMeters();
  const usage = await Promise.all(
    meters.map(async (meter): Promise<MeterUsage> => {
      const base = {
        key: meter.key,
        label: meter.label,
        description: meter.description,
        period: typeof meter.period === 'function' ? ('custom' as const) : meter.period,
        core: meter.core,
        limit: limits[meter.key] ?? defaultMeterLimit(meter.key) ?? null,
      };
      try {
        const { used, window } = await countIn(meter, orgId, now);
        return { ...base, used, window, countFailed: false };
      } catch (error) {
        logger.error('meters: a meter could not be counted for the admin page', {
          orgId,
          key: meter.key,
          error: error instanceof Error ? error.message : String(error),
        });
        return { ...base, used: null, window: null, countFailed: true };
      }
    })
  );
  const known = new Set(meters.map((m) => m.key));
  const unregistered = Object.fromEntries(
    Object.entries(limits).filter(([key]) => !known.has(key))
  );
  return { meters: usage, unregistered };
}
