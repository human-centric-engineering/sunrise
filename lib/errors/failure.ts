/**
 * Recording a failure
 *
 * The one place a failure gets its reference and its log line. Every shared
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
    options.request?.headers?.get('x-request-id') ??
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
  sunriseRecordedFailures?: WeakMap<object, { reference: string; requestId: string }>;
};
const recorded = (globalForFailures.sunriseRecordedFailures ??= new WeakMap());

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
 * beside the request id, and returns the reference to show.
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
  const earlier = key && requestId ? recorded.get(key) : undefined;
  // Only for a request known to be the same one. An error object kept and
  // thrown again later (a cached rejected promise) is a new failure for the
  // next person, and with no request id the two cannot be told apart. Logging
  // twice is the safe answer: both references can be found.
  // And never against a reference passed in: the browser has worked that one out
  // already, so it is the one that must be in the log.
  if (
    earlier &&
    earlier.requestId === requestId &&
    (options.reference === undefined || options.reference === earlier.reference)
  ) {
    return earlier.reference;
  }

  const reference = options.reference ?? createErrorReference();
  if (key && requestId) recorded.set(key, { reference, requestId });

  (options.log ?? logger).error(message, error, {
    ...options.meta,
    reference,
    ...(requestId ? { requestId } : {}),
  });
  return reference;
}
