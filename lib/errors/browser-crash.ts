/**
 * Telling the server about a crash in the browser
 *
 * A browser crash is in no server log, so there is nothing for support to look
 * up until the server is told. The server logs it and answers with the
 * reference it used, and that is the one to show.
 *
 * @see app/api/v1/client-errors/route.ts
 */

import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import {
  CLIENT_ERROR_NAMES,
  clientErrorResultSchema,
  type ClientErrorReport,
} from '@/lib/validations/client-error';

/** After this long the page goes without a reference. */
const TIMEOUT_MS = 10_000;

/**
 * Reports already sent, by error. React runs an effect twice in development,
 * and one crash must not come back with two references.
 */
const reports = new WeakMap<object, Promise<string | null>>();

function errorName(error: unknown): ClientErrorReport['name'] {
  const name = error instanceof Error ? error.name : undefined;
  return CLIENT_ERROR_NAMES.find((known) => known === name) ?? 'other';
}

async function send(report: ClientErrorReport): Promise<string | null> {
  try {
    const result = await apiClient.post<unknown>(API.PUBLIC.CLIENT_ERRORS, {
      body: report,
      // `keepalive`: the report still arrives if the person leaves at once.
      options: { keepalive: true, signal: AbortSignal.timeout(TIMEOUT_MS) },
    });
    return clientErrorResultSchema.parse(result).reference;
  } catch {
    // Offline, over the rate limit, or the server is down too. The error page
    // is already showing; it must not fail because this did.
    return null;
  }
}

/**
 * Reports a crash and returns the reference it was logged under, or `null` if
 * the report did not get through. Never rejects.
 *
 * @param eventId - What `trackError()` returned. Sent when it is a Sentry id.
 */
export function reportBrowserCrash(
  error: unknown,
  boundary: ClientErrorReport['boundary'],
  eventId?: string
): Promise<string | null> {
  const key = typeof error === 'object' && error !== null ? error : null;
  const earlier = key ? reports.get(key) : undefined;
  if (earlier) return earlier;

  const report = send({
    boundary,
    name: errorName(error),
    ...(eventId && /^[0-9a-f]{32}$/.test(eventId) ? { eventId } : {}),
  });
  if (key) reports.set(key, report);
  return report;
}
