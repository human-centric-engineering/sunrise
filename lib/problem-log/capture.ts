/**
 * How a failure gets into the problem log (sunrise#1560, t-1269).
 *
 * `recordFailure()` calls {@link captureFailure} through `globalThis`
 * (`lib/errors/failure.ts` says why), after it has logged the failure. This
 * notes at once whose failure it was, while the request's stores can still be
 * read, and leaves the rest to `lib/problem-log/store.ts`, which is loaded on
 * the first failure so a healthy server never pays for it.
 *
 * What holds whatever goes wrong here:
 *
 * - **It never throws and is never waited for.** The write starts at once, and
 *   `keepRunningAfterResponse()` keeps a serverless function alive until it ends.
 * - **It is its own connection and transaction**, so the failing transaction
 *   rolling back leaves it alone.
 * - **It does not add to an outage.** Two writes at a time and a hundred waiting
 *   at most, each for ten seconds at most. When the database cannot be reached or
 *   does not answer, none is started for half a minute. What is not stored is
 *   still in the server log.
 * - **One entry cannot stop the others.** Whatever is wrong with a request's
 *   cookies, headers or codes costs that entry only, and never causes the pause.
 * - **It cannot record itself.** A failed write is a warning in the log, never
 *   a `recordFailure()`.
 *
 * Tenancy posture: shared-by-decision — one queue and one pause for the process,
 * because the database they protect is one. Each entry names its own org.
 *
 * @see .context/errors/problem-log.md
 */

import { keepRunningAfterResponse } from '@/lib/api/after-response';
import type { CapturedFailure } from '@/lib/errors/failure';
import { isErrorReference } from '@/lib/errors/reference';
import { describeThrown } from '@/lib/fork-init';
import { logger } from '@/lib/logging';

const MAX_RUNNING = 2;
const MAX_WAITING = 100;
const WAIT_AT_MOST_MS = 10_000;
const GIVE_UP_AFTER_MS = 10_000;
const PAUSE_AFTER_FAILURE_MS = 30_000;
/** How often the log may say that entries are being dropped. */
const WARN_EVERY_MS = 30_000;

/**
 * Prisma's codes for a database that cannot be reached, is out of connections, or
 * is too slow, and Node's and Postgres's own. Node's comes with no message when a
 * host has two addresses; Postgres's is for a server shutting down or starting.
 */
const UNREACHABLE =
  /^(P1000|P1001|P1002|P1003|P1008|P1010|P1011|P1017|P2024|P2028|P2037|ECONNREFUSED|ECONNRESET|ETIMEDOUT|57P0[123])$/;
/** The same in a message, where the code is a general one or missing. */
const UNREACHABLE_WORDS =
  /ECONN|\b57P0[123]\b|ETIMEDOUT|connection (terminated|timeout)|connect(ing)? to|closed the connection|timeout exceeded|timed out/i;

/** Where a stored entry is, for the same failure recorded again under another reference. */
export interface StoredEntry {
  id: string;
  orgId: string;
}

/** A failure with what was known about the request at the moment it happened. */
export interface PendingProblem extends Omit<CapturedFailure, 'earlier'> {
  at: Date;
  /** The org in context, or `null` with none. */
  orgId: string | null;
  /** Who was acting in that org. Nobody for a job, or for work in an org they had not entered. */
  userId?: string;
}

interface Capture {
  reference: string;
  stored: Promise<StoredEntry | null>;
}

/** What this reads of the tenant context (`lib/tenancy/context.ts`). */
interface Entered {
  orgId: string | null;
  source: string;
}

/** The stores the guards enter, read off `globalThis` so nothing heavy is imported here. */
const globalStores = globalThis as unknown as {
  sunriseTenantContext?: { getStore(): Entered | undefined };
  sunriseRequestScope?: { getStore(): { userId?: string; orgId?: string } | undefined };
  sunriseCaptureFailure?: (failure: CapturedFailure) => unknown;
};

let running = 0;
/** Told `true` when a slot is theirs, `false` when nothing is being stored for now. */
const waiting: ((mine: boolean) => void)[] = [];
let pausedUntil = 0;
let quietUntil = 0;

function paused(): boolean {
  return Date.now() < pausedUntil;
}

/** Say, at most once in a while, that an entry was dropped because the queue is not moving. */
function warnDropped(reference: string): void {
  if (Date.now() < quietUntil) return;
  quietUntil = Date.now() + WARN_EVERY_MS;
  logger.warn('problem-log: the queue is not keeping up; some failures are only logged', {
    reference,
  });
}

/**
 * Take one of the slots, waiting for one if need be. `false` when none came in
 * time, or nothing is being stored for now. That is a busy queue, not a broken
 * database, so it drops this entry and pauses nobody.
 */
async function takeSlot(reference: string): Promise<boolean> {
  if (paused()) return false;
  if (running < MAX_RUNNING) {
    running += 1;
    return true;
  }
  return new Promise((resolve) => {
    const turn = (mine: boolean): void => {
      clearTimeout(timer);
      resolve(mine);
    };
    const timer = setTimeout(() => {
      const at = waiting.indexOf(turn);
      if (at !== -1) waiting.splice(at, 1);
      warnDropped(reference);
      resolve(false);
    }, WAIT_AT_MOST_MS);
    waiting.push(turn);
  });
}

function releaseSlot(): void {
  // Handed straight on, so `running` does not move.
  const next = waiting.shift();
  if (next) next(true);
  else running -= 1;
}

/** Store nothing for a while, and send away whoever is waiting to. */
function pause(reference: string, reason: string): void {
  const already = paused();
  pausedUntil = Date.now() + PAUSE_AFTER_FAILURE_MS;
  for (const turn of waiting.splice(0)) turn(false);
  if (already) return;
  logger.warn('problem-log: the database did not answer; storing no entries for 30 seconds', {
    reference,
    reason,
  });
}

/**
 * Whether an error says the database could not be reached, rather than that it
 * would not take this entry. Only the first is a reason to stop storing others'.
 */
function isUnreachable(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ('code' in error && typeof error.code === 'string' && UNREACHABLE.test(error.code))
    return true;
  if (!('message' in error) || typeof error.message !== 'string') return false;
  // The last line: Prisma puts the calling code in the ones above it.
  return UNREACHABLE_WORDS.test(error.message.trim().split('\n').at(-1) ?? '');
}

/** Store the entry once a slot is free, and give up on it after a while. Never rejects. */
async function write(problem: PendingProblem, earlier?: Capture): Promise<StoredEntry | null> {
  // Before taking a slot: the earlier write may be waiting for one too.
  const entry = earlier ? await earlier.stored : null;
  // Recorded again under the same reference, and kept the first time.
  if (entry && earlier?.reference === problem.reference) return entry;
  if (!(await takeSlot(problem.reference))) return null;

  let atTable = false;
  let givenUp = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expire = (): void => {};
  const expired = new Promise<never>((_resolve, reject) => {
    expire = () => {
      givenUp = true;
      reject(new Error('Timed out'));
    };
  });
  const startTimer = (): void => {
    clearTimeout(timer);
    timer = setTimeout(expire, GIVE_UP_AFTER_MS);
  };
  /** Asked before the table is touched. It gets its own ten seconds, and none once given up on. */
  const mayWrite = (): boolean => {
    if (givenUp) return false;
    atTable = true;
    startTimer();
    return true;
  };
  /**
   * Keeps its slot until the database has really answered, even once given up
   * on, so a database that hangs holds two connections and never a third. A
   * lookup that never answers keeps its slot for good, and two stop the log until
   * the process restarts: letting go would add a connection each time instead.
   */
  const store = async (): Promise<StoredEntry | null> => {
    try {
      const { storeProblem } = await import('@/lib/problem-log/store');
      return await storeProblem(problem, entry, mayWrite);
    } finally {
      releaseSlot();
    }
  };

  startTimer();
  try {
    return await Promise.race([store(), expired]);
  } catch (error) {
    const { reference } = problem;
    const reason = describeThrown(error);
    if (atTable && (givenUp || isUnreachable(error))) pause(reference, reason);
    else logger.warn('problem-log: could not store an entry', { reference, reason });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whose failure it was: the person the guard let in, and only while the work is
 * in the org it let them into.
 *
 * Work for an org on somebody's request is not work they did in it. The tick
 * runs every org's jobs, and an admin route may act in a customer's org, with
 * the person who asked still in the request scope. Naming them would show a
 * customer who the vendor's staff are. So a job, a system scope and any other
 * org have nobody.
 */
function personIn(entered: Entered | undefined): string | undefined {
  const request = globalStores.sunriseRequestScope?.getStore();
  // In no org there is no other org to be named in: at `multi` nothing is stored.
  if (!entered) return request?.userId;
  if (entered.source === 'job' || entered.source === 'system') return undefined;
  return entered.orgId === request?.orgId ? request?.userId : undefined;
}

function isCapture(value: unknown): value is Capture {
  return typeof value === 'object' && value !== null && 'stored' in value && 'reference' in value;
}

/**
 * Take a failure for the problem log. Returns at once: a handle on the entry to
 * come, or `undefined` when there will be none.
 */
export function captureFailure(failure: CapturedFailure): Capture | undefined {
  const { earlier, ...rest } = failure;
  if (paused() || !isErrorReference(failure.reference)) return undefined;
  if (waiting.length >= MAX_WAITING) {
    warnDropped(failure.reference);
    return undefined;
  }
  const entered = globalStores.sunriseTenantContext?.getStore();
  const problem: PendingProblem = {
    ...rest,
    at: new Date(),
    orgId: entered?.orgId ?? null,
    userId: personIn(entered),
  };
  const stored = write(problem, isCapture(earlier) ? earlier : undefined);
  keepRunningAfterResponse(stored, 'Problem log write');
  return { reference: failure.reference, stored };
}

/**
 * Turn the problem log on for this process. `instrumentation.ts` calls it when
 * the server starts; a job run by a script of its own calls it for itself.
 */
export function installProblemCapture(): void {
  globalStores.sunriseCaptureFailure = captureFailure;
}

/** Test-only: forget the queue and the pause, and turn the log off. */
export function __resetProblemCaptureForTests(): void {
  running = 0;
  for (const turn of waiting.splice(0)) turn(false);
  pausedUntil = 0;
  quietUntil = 0;
  delete globalStores.sunriseCaptureFailure;
}
