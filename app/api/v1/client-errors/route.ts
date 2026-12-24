/**
 * Browser crash reports
 *
 * POST /api/v1/client-errors — `{ boundary, name, eventId? }`, sent by an error
 * page when the browser, not the server, was what failed. Logs one line and
 * answers `{ reference }`, the reference on that line, for the page to show.
 *
 * Authentication: none. A crash can happen to anyone, signed in or not.
 *
 * What keeps it safe to leave open: the policy table caps it per IP, the body
 * is refused past 1 KB, and the shape takes only listed values
 * (`lib/validations/client-error.ts`), so the body cannot put a caller's own
 * words in the log. Of the headers, `x-request-id` is kept only when it looks
 * like an id (`lib/logging/request-id.ts`); `User-Agent` is logged as sent,
 * wherever personal data is not redacted. The user on the line is read from the
 * session, not the body, and so is the org whose problem log gets an entry.
 */

import type { NextRequest } from 'next/server';

import { getRouteLogger } from '@/lib/api/context';
import { APIError, handleAPIError, ValidationError } from '@/lib/api/errors';
import { successResponse } from '@/lib/api/responses';
import { recordFailure } from '@/lib/errors/failure';
import { clientErrorReportSchema } from '@/lib/validations/client-error';

/** A real report is about 100 bytes. */
const MAX_BODY_BYTES = 1024;

/** The body, read no further than the limit whatever `Content-Length` says. */
async function readSmallBody(request: Request): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new APIError('Request body too large', 'PAYLOAD_TOO_LARGE', 413);
    }
    text += decoder.decode(value, { stream: true });
  }
}

function parseReport(body: string) {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new ValidationError('Invalid JSON in request body');
  }
  const parsed = clientErrorReportSchema.safeParse(json);
  // Not which field: the issues quote what was sent, and this gets logged.
  if (!parsed.success) throw new ValidationError('Invalid request body');
  return parsed.data;
}

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const report = parseReport(await readSmallBody(request));
    const reference = recordFailure('Page crashed in the browser', undefined, {
      log: await getRouteLogger(request),
      request,
      meta: { errorType: 'browser', ...report },
      problem: { code: 'BROWSER_CRASHED' },
      sessionHeaders: request.headers,
      // Anyone can post here, so only someone signed in reaches an org's log.
      sessionRequired: true,
    });
    return successResponse({ reference }, undefined, { status: 201 });
  } catch (error) {
    return handleAPIError(error, { request });
  }
}
