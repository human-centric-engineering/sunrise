/**
 * A browser crash, as an error page reports it to
 * `POST /api/v1/client-errors`.
 *
 * The route is public, so every field is a choice from a list or a fixed
 * format. Nothing here can carry a sentence, a URL or a personal detail: not
 * the error's message, not its stack, not the page it happened on.
 */

import { z } from 'zod';

/** The kinds of error worth telling apart in a log. Anything else is `other`. */
export const CLIENT_ERROR_NAMES = [
  'Error',
  'TypeError',
  'ReferenceError',
  'RangeError',
  'SyntaxError',
  'ChunkLoadError',
  'APIClientError',
  'other',
] as const;

export const clientErrorReportSchema = z.strictObject({
  /** Which error page showed: a route's (`error.tsx`), or the whole app's. */
  boundary: z.enum(['route', 'global']),
  /** The error's `name`. */
  name: z.enum(CLIENT_ERROR_NAMES),
  /** Sentry's id for the same crash, where Sentry is set up: it has the stack. */
  eventId: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .optional(),
});

export type ClientErrorReport = z.infer<typeof clientErrorReportSchema>;

/** What the route answers: the reference it logged the crash under. */
export const clientErrorResultSchema = z.object({ reference: z.string() });
