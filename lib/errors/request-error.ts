/**
 * Failures Next catches itself: a page that throws while rendering on the
 * server, a server action, or a route handler or proxy that lets an error out.
 * `instrumentation.ts` hands each one here from `onRequestError`.
 *
 * @see .context/errors/error-references.md
 */

import type { Instrumentation } from 'next';

import { recordFailure } from '@/lib/errors/failure';
import { errorReferenceFromDigest } from '@/lib/errors/reference';
import { acceptRequestId } from '@/lib/logging/request-id';

type RequestErrorArgs = Parameters<Instrumentation.onRequestError>;

/** Next's digest on an error, which is all the browser is sent about it. */
function digestOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('digest' in error)) return undefined;
  return typeof error.digest === 'string' && error.digest ? error.digest : undefined;
}

/**
 * Logs the failure under the reference the error boundary will show. With no
 * digest (a route handler, the proxy) nothing in the browser can show one, and
 * the line gets a new reference.
 */
export function recordRequestError(
  error: RequestErrorArgs[0],
  request: Pick<RequestErrorArgs[1], 'method' | 'headers'>,
  context: Pick<RequestErrorArgs[2], 'routePath' | 'routeType' | 'renderSource'>
): void {
  const digest = digestOf(error);
  const header = request.headers['x-request-id'];
  recordFailure('Request failed on the server', error, {
    requestId: acceptRequestId(Array.isArray(header) ? header[0] : header),
    reference: digest ? errorReferenceFromDigest(digest) : undefined,
    problem: { code: context.routeType === 'render' ? 'PAGE_FAILED' : 'REQUEST_FAILED' },
    // No guard runs for a page, so the org comes from the session.
    sessionHeaders: request.headers,
    meta: {
      errorType: 'request',
      // The route's pattern (`/orders/[id]`), never the path: a path can hold
      // a credential, and its query a personal detail.
      endpoint: context.routePath,
      method: request.method,
      routeType: context.routeType,
      renderSource: context.renderSource,
      digest,
    },
  });
}
