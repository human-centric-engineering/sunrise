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
 *   `after()` keeps a serverless function alive until it ends.
 * - **It is its own connection and transaction**, so the failing transaction
 *   rolling back leaves it alone.
 * - **It does not add to an outage.** Two writes at a time, a hundred waiting at
 *   most, each given up on after ten seconds, and none for half a minute after
 *   one fails. What is not stored is still in the server log.
 * - **It cannot record itself.** A failed write is a warning in the log, never
 *   a `recordFailure()`.
 *
 * Tenancy posture: shared-by-decision — one queue and one pause for the process,
 * because the database they protect is one. Each entry names its own org.
 *
 * @see .context/errors/problem-log.md
 */

import { after } from 'next/server';

import type { CapturedFailure } from '@/lib/errors/failure';
import { isErrorReference } from '@/lib/errors/reference';
import { describeThrown } from '@/lib/fork-init';
import { logger } from '@/lib/logging';

const MAX_RUNNING = 2;
const MAX_WAITING = 100;
const GIVE_UP_AFTER_MS = 10_000;
const PAUSE_AFTER_FAILURE_MS = 30_000;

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
  userId?: string;
}

interface Capture {
  stored: Promise<StoredEntry | null>;
}

/** The stores the guards enter, read off `globalThis` so nothing heavy is imported here. */
const globalStores = globalThis as unknown as {
  sunriseTenantContext?: { getStore(): { orgId: string | null } | undefined };
  sunriseRequestScope?: { getStore(): { userId?: string } | undefined };
  sunriseCaptureFailure?: (failure: CapturedFailure) => unknown;
};

let running = 0;
const waiting: (() => void)[] = [];
let pausedUntil = 0;

function paused(): boolean {
  return Date.now() < pausedUntil;
}

/** Take one of the slots, or wait for one. */
async function slot(): Promise<void> {
  if (running >= MAX_RUNNING) {
    // The slot is handed over by `release`, so `running` does not move.
    await new Promise<void>((resolve) => waiting.push(resolve));
    return;
  }
  running += 1;
}

function release(): void {
  const next = waiting.shift();
  if (next) next();
  else running -= 1;
}

function giveUp(): { expired: Promise<never>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Timed out')), GIVE_UP_AFTER_MS);
  });
  return { expired, cancel: () => clearTimeout(timer) };
}

async function write(problem: PendingProblem, earlier?: Capture): Promise<StoredEntry | null> {
  // Before taking a slot: the earlier write may be waiting for one too.
  const entry = earlier ? await earlier.stored : null;
  await slot();
  const { expired, cancel } = giveUp();
  try {
    if (paused()) return null;
    const work = import('@/lib/problem-log/store').then(({ storeProblem }) =>
      storeProblem(problem, entry)
    );
    // Given up on, it may still fail later, with nobody left to catch it.
    work.catch(() => undefined);
    return await Promise.race([work, expired]);
  } catch (error) {
    pausedUntil = Date.now() + PAUSE_AFTER_FAILURE_MS;
    logger.warn('problem-log: could not store an entry; storing none for 30 seconds', {
      reference: problem.reference,
      reason: describeThrown(error),
    });
    return null;
  } finally {
    cancel();
    release();
  }
}

/** Keep a serverless function alive for the write. Outside a request there is none to keep. */
function keepAlive(work: Promise<unknown>): void {
  try {
    after(work);
  } catch {
    // A job, a script, or a host with no `waitUntil`: the process itself lives on.
  }
}

function isCapture(value: unknown): value is Capture {
  return typeof value === 'object' && value !== null && 'stored' in value;
}

/**
 * Take a failure for the problem log. Returns at once: a handle on the entry to
 * come, or `undefined` when there will be none.
 */
export function captureFailure(failure: CapturedFailure): Capture | undefined {
  const { earlier, ...rest } = failure;
  if (paused() || waiting.length >= MAX_WAITING || !isErrorReference(failure.reference)) {
    return undefined;
  }
  const problem: PendingProblem = {
    ...rest,
    at: new Date(),
    orgId: globalStores.sunriseTenantContext?.getStore()?.orgId ?? null,
    userId: globalStores.sunriseRequestScope?.getStore()?.userId,
  };
  const stored = write(problem, isCapture(earlier) ? earlier : undefined);
  keepAlive(stored);
  return { stored };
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
  waiting.length = 0;
  pausedUntil = 0;
  delete globalStores.sunriseCaptureFailure;
}
