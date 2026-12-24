/**
 * Error references
 *
 * The short code a person sees when something fails and support searches the
 * logs for, such as `K7QM-3XTP`. This module is the only place that makes one.
 * To mint and log one for a failure, call `recordFailure()`
 * (`lib/errors/failure.ts`); a reference nobody logged leads nowhere.
 *
 * Isomorphic: the error boundaries need {@link errorReferenceFromDigest} in the
 * browser.
 *
 * @see .context/errors/error-references.md
 */

/**
 * Digits and capitals that are not mistaken for each other when a reference is
 * read out or typed back. Left out: 0 and O, 1, I and L, the letters that look
 * like a digit kept here (Z, S, B), and vowels, so that none spells a word.
 */
const ALPHABET = '23456789CDFGHJKMNPQRTVWX';

/**
 * 24 characters, 8 places: about 110 billion references. With 10,000 failures
 * kept, the chance that any two share one is about 1 in 2,000, and the time of
 * the failure tells those two apart.
 */
const LENGTH = 8;
const SPACE = ALPHABET.length ** LENGTH;

function format(characters: string): string {
  return `${characters.slice(0, 4)}-${characters.slice(4)}`;
}

/**
 * A new random reference. Call it on the server only: a reference made in the
 * browser is in no server log. It takes no input, so nothing a caller sends
 * (an `x-request-id`, say) can choose or repeat one.
 */
export function createErrorReference(): string {
  // Bytes past the last whole multiple of the alphabet are thrown away, so
  // every character is equally likely.
  const limit = 256 - (256 % ALPHABET.length);
  let characters = '';
  while (characters.length < LENGTH) {
    for (const byte of crypto.getRandomValues(new Uint8Array(LENGTH * 2))) {
      if (byte < limit && characters.length < LENGTH) {
        characters += ALPHABET[byte % ALPHABET.length];
      }
    }
  }
  return format(characters);
}

/**
 * The reference for a page that failed while rendering on the server.
 *
 * Next sends the browser only the error's `digest`, a hash it makes on the
 * server and hands to `onRequestError` as well. Working the reference out from
 * it on both sides gives the log line and the page the same one, with no
 * request between them. The digest covers the message and stack, so the same
 * fault at the same place has the same reference each time: the request id and
 * the time on the log line say which occurrence it was.
 */
export function errorReferenceFromDigest(digest: string): string {
  // cyrb53: a well-spread 53-bit string hash. Not a secret, so it need not be
  // cryptographic, and it has to run synchronously while a page renders.
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < digest.length; i++) {
    const code = digest.charCodeAt(i);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  let rest = (4294967296 * (2097151 & b) + (a >>> 0)) % SPACE;

  let characters = '';
  for (let i = 0; i < LENGTH; i++) {
    characters = ALPHABET[rest % ALPHABET.length] + characters;
    rest = Math.floor(rest / ALPHABET.length);
  }
  return format(characters);
}

/** Whether a value has the shape of a reference. */
export function isErrorReference(value: unknown): value is string {
  return (
    typeof value === 'string' && /^[2-9CDFGHJKMNPQRTVWX]{4}-[2-9CDFGHJKMNPQRTVWX]{4}$/.test(value)
  );
}
