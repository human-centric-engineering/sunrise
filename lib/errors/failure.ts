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
 * Errors already recorded, so one that is recorded where it is caught and then
 * thrown on to a guard or a stream keeps its reference and is logged once.
 */
const recorded = new WeakMap<object, { reference: string; requestId?: string }>();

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
  // Read loosely: whatever is missing here, the failure must still be recorded.
  const requestId =
    options.requestId ??
    options.request?.headers?.get('x-request-id') ??
    globalForRequestScope.sunriseRequestScope?.getStore()?.requestId;

  const key = typeof error === 'object' && error !== null ? error : null;
  const earlier = key ? recorded.get(key) : undefined;
  // The same request only: an error object kept and thrown again later (a
  // cached rejected promise) is a new failure for the next person.
  if (earlier && earlier.requestId === requestId) return earlier.reference;

  const reference = options.reference ?? createErrorReference();
  if (key) recorded.set(key, { reference, requestId });

  (options.log ?? logger).error(message, error, {
    ...options.meta,
    reference,
    ...(requestId ? { requestId } : {}),
  });
  return reference;
}
