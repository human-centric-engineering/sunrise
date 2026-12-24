'use client';

import { useCallback, useState } from 'react';

import { reportBrowserCrash } from '@/lib/errors/browser-crash';
import { errorReferenceFromDigest, isErrorReference } from '@/lib/errors/reference';
import type { ClientErrorReport } from '@/lib/validations/client-error';

/** The reference an error arrived with, if the server already logged it. */
function knownReference(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  // A page that failed on the server: Next sends its digest.
  if ('digest' in error && typeof error.digest === 'string' && error.digest) {
    return errorReferenceFromDigest(error.digest);
  }
  // An `APIClientError` a component let through to the error page.
  if ('reference' in error && isErrorReference(error.reference)) return error.reference;
  return null;
}

/**
 * The reference an error page shows.
 *
 * An error the server logged already has one. Any other is a crash in the
 * browser: call `report` from the page's effect to have the server log it, and
 * `reference` fills in when it answers. It stays `null` if the report fails, so
 * a page never shows a reference that finds nothing.
 */
export function useErrorReference(error: unknown): {
  reference: string | null;
  report: (boundary: ClientErrorReport['boundary'], eventId?: string) => void;
} {
  const known = knownReference(error);
  const [answer, setAnswer] = useState<{ error: unknown; reference: string | null } | null>(null);

  const report = useCallback(
    (boundary: ClientErrorReport['boundary'], eventId?: string) => {
      if (known !== null) return;
      void reportBrowserCrash(error, boundary, eventId).then((reference) =>
        setAnswer({ error, reference })
      );
    },
    [error, known]
  );

  const answered = answer && answer.error === error ? answer.reference : null;
  return { reference: known ?? answered, report };
}
