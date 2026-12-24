/**
 * Writing one entry to an org's problem log. Loaded and called only by
 * `lib/problem-log/capture.ts`, which bounds it and catches what it throws.
 *
 * Tenancy posture: row-keyed — `fullUntil` by org id, and it says only that the
 * org reached its hourly limit, or its share of browser crashes.
 *
 * @see .context/errors/problem-log.md
 */

import { Prisma } from '@prisma/client';

import { auth } from '@/lib/auth/config';
import { sessionPrincipal } from '@/lib/auth/session-principal';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import type { PendingProblem, StoredEntry } from '@/lib/problem-log/capture';
import {
  browserCrashesPerHour,
  classifyProblem,
  isGeneralProblemCode,
  isProblemCode,
  problemsPerHour,
  relatedRecordOf,
  warnUnknownProblemCode,
  type CoreProblemCode,
} from '@/lib/problem-log/registry';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { isMultiTenant, runAsOrg } from '@/lib/tenancy/context';
import { HostLookupError } from '@/lib/tenancy/host-routing';
import { requestOrgOf } from '@/lib/tenancy/request-org';

const HOUR_MS = 60 * 60 * 1000;
/** How long an org that reached its limit is not asked about again. */
const FULL_FOR_MS = 60_000;
/** Shorter than the ten seconds `capture.ts` allows, so the connection is given back first. */
const TRANSACTION_LIMITS = { maxWait: 2_000, timeout: 5_000 };
/** The proxy keeps an id a request arrives with, so it is stored only when it looks like one. */
const REQUEST_ID = /^[A-Za-z0-9_:-]{1,64}$/;

const BROWSER_CRASHED: CoreProblemCode = 'BROWSER_CRASHED';

/** How often the log may say that a session could not be read. */
const WARN_EVERY_MS = 30_000;

let quietUntil = 0;
const fullUntil = new Map<string, number>();
/** Its key for an org's share of browser crashes, which fills before the whole. */
const browserKey = (orgId: string): string => `${orgId}:browser`;

interface Owner {
  orgId: string;
  userId?: string;
}

/** Headers as Next hands them to `onRequestError`, or as a request has them. */
function toHeaders(from: NonNullable<PendingProblem['sessionHeaders']>): Headers {
  if (from instanceof Headers) return from;
  const headers = new Headers();
  for (const [name, value] of Object.entries(from)) {
    for (const one of Array.isArray(value) ? value : [value]) {
      if (one === undefined) continue;
      try {
        headers.append(name, one);
      } catch {
        // Not one `Headers` takes, such as HTTP/2's `:authority`. The rest still count.
      }
    }
  }
  return headers;
}

interface SignedIn {
  userId: string;
  orgId: string | null;
}

/**
 * The signed-in person behind these headers, and the org a guard would enter for
 * them. A session that cannot be read is nobody's: the headers are a caller's,
 * and better-auth throws on a damaged cookie.
 *
 * That may cost the entry, so the log says so. At most once in a while for the
 * whole process, as anyone can send a damaged cookie as often as they like.
 */
async function fromSession(problem: PendingProblem): Promise<SignedIn | null> {
  if (!problem.sessionHeaders) return null;
  try {
    return await readSession(toHeaders(problem.sessionHeaders));
  } catch (error) {
    if (Date.now() >= quietUntil) {
      quietUntil = Date.now() + WARN_EVERY_MS;
      logger.warn('problem-log: could not read who was signed in; an entry may be missing', {
        reference: problem.reference,
        // The kind of error only: its message can quote the cookie.
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }
    return null;
  }
}

async function readSession(headers: Headers): Promise<SignedIn | null> {
  // Only a read: no guard asked, so nothing here should lengthen the session.
  const session = await auth.api.getSession({ headers, query: { disableRefresh: true } });
  if (!session) return null;
  let named: string | null;
  try {
    named = await requestOrgOf(headers);
  } catch (error) {
    if (error instanceof HostLookupError) throw error;
    // A host that names no org.
    return { userId: session.user.id, orgId: null };
  }
  const { principal } = await sessionPrincipal(session, named);
  return { userId: session.user.id, orgId: principal.orgId ?? null };
}

/**
 * Whose log this goes in, or `null` when no org can be named.
 *
 * The org in context first. With none, the org the error was thrown in, if it
 * came out of one: the visitor's own org may be another, and an entry in the
 * wrong org is worse than none. Only then the visitor's session.
 */
async function ownerOf(problem: PendingProblem): Promise<Owner | null> {
  const { orgId: entered, thrownIn, sessionRequired, userId } = problem;
  if (entered !== null) return { orgId: entered, userId };
  const multi = isMultiTenant();
  if (multi && thrownIn === null) return null;

  const session = await fromSession(problem);
  if (sessionRequired && !session?.orgId) return null;
  const orgId = thrownIn ?? session?.orgId ?? (multi ? null : INSTALL_ORG_ID);
  if (orgId === null) return null;
  // Named only when it is the org they are in.
  if (session?.orgId === orgId) return { orgId, userId: session.userId };
  return { orgId, userId: multi ? undefined : userId };
}

/** Whether the org was found full in the last minute, for this code. */
function knownFull(orgId: string, code: string): boolean {
  const keys = code === BROWSER_CRASHED ? [orgId, browserKey(orgId)] : [orgId];
  return keys.some((key) => {
    const until = fullUntil.get(key);
    if (until === undefined) return false;
    if (Date.now() < until) return true;
    fullUntil.delete(key);
    return false;
  });
}

/** Whether the org may gain another entry now. Two servers asking at once can each add one over. */
async function hasRoom(
  tx: Prisma.TransactionClient,
  orgId: string,
  code: string
): Promise<boolean> {
  const since = new Date(Date.now() - HOUR_MS);
  const under = async (limit: number, key: string, of: { code?: string }): Promise<boolean> => {
    const lastHour = await tx.orgProblem.count({
      where: { orgId, ...of, createdAt: { gte: since } },
      take: limit,
    });
    if (lastHour < limit) return true;
    fullUntil.set(key, Date.now() + FULL_FOR_MS);
    logger.warn('problem-log: an org reached its hourly limit; its failures are only logged', {
      orgId,
      limit,
      ...of,
    });
    return false;
  };
  if (!(await under(problemsPerHour(), orgId, {}))) return false;
  if (code !== BROWSER_CRASHED) return true;
  return under(browserCrashesPerHour(), browserKey(orgId), { code });
}

/**
 * The failure behind an entry reached the person under another reference: a page
 * recorded an error and then threw it. The entry takes that reference, and what
 * the first recording did not know.
 */
async function renameEntry(
  { id, orgId }: StoredEntry,
  problem: PendingProblem,
  what: { area: string; code: string },
  mayWrite: () => boolean
): Promise<void> {
  const session = await fromSession(problem);
  if (!mayWrite()) return;
  await runAsOrg(orgId, async () => {
    const entry = await prisma.orgProblem.findFirst({
      where: { id, orgId },
      select: { code: true, userId: true },
    });
    if (!entry) return;
    await prisma.orgProblem.updateMany({
      where: { id, orgId },
      data: {
        reference: problem.reference,
        ...(isGeneralProblemCode(entry.code) ? what : {}),
        ...(entry.userId === null && session?.orgId === orgId ? { userId: session.userId } : {}),
      },
    });
  });
}

function isMissingReference(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003';
}

/**
 * Store a failure, or change the entry it already has to the reference the
 * person was shown. `null` when there is no org to store it for, or no room.
 *
 * `mayWrite` is asked once whose entry it is has been settled, before the table
 * is touched: `capture.ts` answers `false` when it has given up by then.
 */
export async function storeProblem(
  problem: PendingProblem,
  earlier: StoredEntry | null,
  mayWrite: () => boolean = () => true
): Promise<StoredEntry | null> {
  const { code: named, related } = problem.problem ?? {};
  if (named !== undefined && !isProblemCode(named)) warnUnknownProblemCode(String(named));
  const what = classifyProblem(named, [problem.errorCode, problem.responseCode]);

  if (earlier) {
    await renameEntry(earlier, problem, what, mayWrite);
    return earlier;
  }

  const owner = await ownerOf(problem);
  if (!owner) return null;
  const { orgId } = owner;
  if (knownFull(orgId, what.code)) return null;
  if (!mayWrite()) return null;

  const record = relatedRecordOf(related);
  const requestId =
    problem.requestId && REQUEST_ID.test(problem.requestId) ? problem.requestId : null;
  const add = (userId: string | null): Promise<StoredEntry | null> =>
    runAsOrg(orgId, () =>
      prisma.$transaction(async (tx) => {
        if (!(await hasRoom(tx, orgId, what.code))) return null;
        const { id } = await tx.orgProblem.create({
          data: {
            orgId,
            userId,
            reference: problem.reference,
            ...what,
            relatedKind: record?.kind ?? null,
            relatedId: record?.id ?? null,
            requestId,
            createdAt: problem.at,
          },
          select: { id: true },
        });
        return { id, orgId };
      }, TRANSACTION_LIMITS)
    );

  try {
    return await add(owner.userId ?? null);
  } catch (error) {
    // The person, or the org, was erased by the very request that failed.
    if (!isMissingReference(error)) throw error;
    if (owner.userId === undefined) return null;
  }
  try {
    return await add(null);
  } catch (error) {
    if (isMissingReference(error)) return null;
    throw error;
  }
}

/** Test-only: forget which orgs are at their limit. */
export function __resetProblemStoreForTests(): void {
  fullUntil.clear();
  quietUntil = 0;
}
