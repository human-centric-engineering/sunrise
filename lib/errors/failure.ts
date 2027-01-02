/**
 * Recording a failure
 *
 * The one place a failure gets its reference, its log line and its entry in the
 * org's problem log. Every shared
 * error path ends here: `handleAPIError`, `errorResponse`, `sseResponse`, a
 * page that failed to render (`lib/errors/request-error.ts`) and a crash in
 * the browser (`POST /api/v1/client-errors`). Anything else that must happen
 * once per failure belongs in `recordFailure()`.
 *
 * Client-safe on purpose: `lib/api/errors.ts` imports this, and client code
 * imports that for `ErrorCodes`. Import nothing server-only here.
 *
 * @see .context/errors/error-references.md
 */

import { createErrorReference } from '@/lib/errors/reference';
import { logger, type Logger } from '@/lib/logging';
import { acceptRequestId } from '@/lib/logging/request-id';

export interface RecordFailureOptions {
  /**
   * The request that failed, for its `x-request-id`. Not needed behind
   * `withAuth` / `withAdminAuth`, which put the id in scope.
   */
  request?: { headers: Pick<Headers, 'get'> };
  /** The request id, where the code holds it and no request carries it (the proxy). */
  requestId?: string;
  /** A logger with context of its own, such as `getRouteLogger()`'s. */
  log?: Pick<Logger, 'error'>;
  /** Extra fields for the log line. */
  meta?: Record<string, unknown>;
  /**
   * The reference to use, when the browser works out the same one without
   * being told: `errorReferenceFromDigest()`. Never a value a caller sent.
   */
  reference?: string;
  /** What the org's problem log says about this failure (`.context/errors/problem-log.md`). */
  problem?: {
    /** A code from `lib/app/problem-log.ts`, or one of Sunrise's. Any other is replaced by a general one. */
    code?: string;
    /** The record it was about. Kept only when the kind is registered and the id looks like one. */
    related?: { kind: string; id: string };
  };
  /** The code the response carries. Used for the problem log only when the app registered it. */
  responseCode?: string;
  /**
   * The request's headers, where no guard has entered an org: the problem log
   * then takes the org and the person from their session.
   */
  sessionHeaders?: Headers | Readonly<Record<string, string | string[] | undefined>>;
  /** Keep an entry only for someone signed in: for a report anyone could send. */
  sessionRequired?: boolean;
}

/** A failure as the problem log is handed it. */
export interface CapturedFailure extends Pick<
  RecordFailureOptions,
  'problem' | 'responseCode' | 'sessionHeaders' | 'sessionRequired'
> {
  reference: string;
  requestId?: string;
  /** The error's own `code`, whatever it is. */
  errorCode?: unknown;
  /**
   * The org the error was thrown in, when it has left `runAsOrg()` since. `null`
   * when there was one and it cannot be told which.
   */
  thrownIn?: string | null;
  /** What the hook returned for this error before, when it is recorded again in the same request. */
  earlier?: unknown;
}

/**
 * The problem log's way in (`lib/problem-log/capture.ts`), which needs a server
 * and a database. `instrumentation.ts` puts it on `globalThis`, so this module
 * stays safe for the browser and every copy of it reaches the same one. Absent
 * in the browser, in tests and in a script: the failure is then only logged.
 */
const globalForProblemLog = globalThis as unknown as {
  sunriseCaptureFailure?: (failure: CapturedFailure) => unknown;
};

/** Hands the failure over. The failure is logged by now, so nothing here may throw. */
function capture(failure: CapturedFailure): unknown {
  try {
    return globalForProblemLog.sunriseCaptureFailure?.(failure);
  } catch {
    return undefined;
  }
}

/** The scope `lib/logging/request-scope.ts` enters, read without importing it. */
const globalForRequestScope = globalThis as unknown as {
  sunriseRequestScope?: { getStore(): { requestId?: string } | undefined };
};

/**
 * The id of the request being served, for a log line: the one passed, else the
 * one in scope, else `undefined`.
 */
export function requestIdFor(
  options: Pick<RecordFailureOptions, 'request' | 'requestId'> = {}
): string | undefined {
  // Read loosely: whatever is missing here, the failure must still be recorded.
  return (
    options.requestId ??
    acceptRequestId(options.request?.headers?.get('x-request-id')) ??
    globalForRequestScope.sunriseRequestScope?.getStore()?.requestId
  );
}

/**
 * Errors already recorded, so one that is recorded where it is caught and then
 * thrown on to a guard or a stream keeps its reference and is logged once. On
 * `globalThis` because a route and `instrumentation.ts` are built into separate
 * copies of this module, and an error crosses from one to the other.
 */
const globalForFailures = globalThis as unknown as {
  sunriseRecordedFailures?: WeakMap<
    object,
    {
      reference: string;
      requestId: string;
      problem?: RecordFailureOptions['problem'];
      entry?: unknown;
    }
  >;
};
const recorded = (globalForFailures.sunriseRecordedFailures ??= new WeakMap());

/** What `lib/tenancy/context.ts` notes of errors that leave an org, read without importing it. */
const globalForErrorOrgs = globalThis as unknown as {
  sunriseErrorOrgs?: WeakMap<object, string | null>;
};

/**
 * The first request each error, or cause of one, was recorded in. The first and
 * not the last: an error kept and thrown again later still has the org note of
 * the request it came from, however often the later one records it.
 */
const globalForErrorRequests = globalThis as unknown as {
  sunriseErrorRequests?: WeakMap<object, string>;
};
const errorRequests = (globalForErrorRequests.sunriseErrorRequests ??= new WeakMap());

/**
 * The org an error, or the error it was made from, was thrown in: `undefined`
 * for none, and `null` when the note is from another request.
 */
function orgThrownIn(
  error: object | null,
  requestId: string | undefined
): string | null | undefined {
  let thrownIn: string | null | undefined;
  try {
    let at: unknown = error;
    for (let depth = 0; depth < 5 && typeof at === 'object' && at !== null; depth += 1) {
      const first = errorRequests.get(at);
      if (first === undefined && requestId) errorRequests.set(at, requestId);
      if (thrownIn === undefined) {
        const orgId = globalForErrorOrgs.sunriseErrorOrgs?.get(at);
        const kept = first !== undefined && first !== requestId;
        thrownIn = orgId !== undefined && kept ? null : orgId;
      }
      at = 'cause' in at ? at.cause : null;
    }
  } catch {
    // A `cause` that cannot be read.
  }
  return thrownIn;
}

/** An error's `code`, if it has one that can be read. */
function codeOf(error: object | null): unknown {
  try {
    return error && 'code' in error ? error.code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a response status is a server failure: any 5xx.
 *
 * 501, 502 and 503 count, "not configured" answers included. The person
 * looking at one cannot fix it, and whoever supports them needs the log line.
 */
export function isServerFailure(status: number): boolean {
  return status >= 500;
}

/**
 * Gives a failure its reference, logs it at error level with the reference
 * beside the request id, and returns the reference to show. When it happened in
 * an org, the org's problem log gets an entry too, without holding up the
 * response.
 *
 * Always at error level: `LOG_LEVEL` can hide a lower one, and then the person
 * would be holding a reference that finds nothing.
 *
 * @example
 * ```typescript
 * } catch (err) {
 *   const reference = recordFailure('Order export failed', err, { log, meta: { orderId } });
 *   return errorResponse('Could not export the order', { code: 'EXPORT_FAILED', status: 502, reference });
 * }
 * ```
 */
export function recordFailure(
  message: string,
  error?: unknown,
  options: RecordFailureOptions = {}
): string {
  const requestId = requestIdFor(options);

  const key = typeof error === 'object' && error !== null ? error : null;
  const before = key ? recorded.get(key) : undefined;
  // Only for a request known to be the same one. An error object kept and
  // thrown again later (a cached rejected promise) is a new failure for the
  // next person, and with no request id the two cannot be told apart. Logging
  // twice is the safe answer: both references can be found.
  const earlier = requestId && before?.requestId === requestId ? before : undefined;
  // And never against a reference passed in: the browser has worked that one out
  // already, so it is the one that must be in the log.
  const logged =
    earlier !== undefined &&
    (options.reference === undefined || options.reference === earlier.reference);

  const reference = logged ? earlier.reference : (options.reference ?? createErrorReference());
  // The place nearest the failure knows most about it, so what it said stands.
  const problem = earlier?.problem ? { ...options.problem, ...earlier.problem } : options.problem;
  const remember = (entry: unknown): void => {
    if (key && requestId) recorded.set(key, { reference, requestId, problem, entry });
  };
  remember(earlier?.entry);

  if (!logged) {
    (options.log ?? logger).error(message, error, {
      ...options.meta,
      reference,
      ...(requestId ? { requestId } : {}),
    });
  }

  // Handed over even when it was logged before: the first time there may have
  // been no org to keep it for. The log makes one entry of the two.
  const entry = capture({
    reference,
    requestId,
    problem,
    responseCode: options.responseCode,
    sessionHeaders: options.sessionHeaders,
    sessionRequired: options.sessionRequired,
    errorCode: codeOf(key),
    thrownIn: orgThrownIn(key, requestId),
    earlier: earlier?.entry,
  });
  if (entry) remember(entry);
  return reference;
}
