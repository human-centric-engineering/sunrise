/**
 * The one check on an `x-request-id` a request arrived with.
 *
 * The header is the caller's, and its value goes on every line the request
 * logs. So it is kept only when it looks like an id; anything else counts as
 * missing. An id that passes can still be made up or repeated: it finds log
 * lines, and proves nothing.
 *
 * Pure, with no imports: `lib/errors/failure.ts` brings it into the browser
 * bundle, and the proxy runs it on every request.
 *
 * @see .context/logging/request-context.md
 */

/**
 * What UUIDs, nanoids, hex ids and trace ids (`Root=1-67891233-abc`) are made
 * of. No spaces, quotes or markup, and no `/`, so an id cannot hold a sentence
 * or a link.
 */
const REQUEST_ID = /^[A-Za-z0-9._:=+-]{1,128}$/;

/** The id, when it looks like one; `undefined` for anything else. */
export function acceptRequestId(value: string | null | undefined): string | undefined {
  return typeof value === 'string' && REQUEST_ID.test(value) ? value : undefined;
}
