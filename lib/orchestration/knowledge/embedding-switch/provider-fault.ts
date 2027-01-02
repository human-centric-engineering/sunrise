/**
 * Whose fault a failed embed call of the embedding switch is: the document's,
 * or the provider's, and then whether it passes on its own (t-1285).
 *
 * Decided here rather than from `ProviderError.retriable`, which is true only
 * for an answer with a retriable HTTP status. A host that never answered has no
 * status, so it reads as not retriable, and chat's failover and the workflow
 * engine's retries depend on that staying so (see `isRequestFault` in
 * `lib/orchestration/llm/provider.ts`).
 */

import { ProviderError } from '@/lib/orchestration/llm/provider';
import { ProviderCallRefusedError } from '@/lib/orchestration/llm/provider-eligibility';
import { SpendCapExceededError } from '@/lib/orchestration/llm/spend-caps';

/**
 * - `unreachable`: the host gave no answer at all.
 * - `busy`: it answered that it is overloaded, rate limited or failing.
 * - `needs_person`: it stays until a person acts: a spend cap, a refused key,
 *   a provider that is gone or cannot embed.
 *
 * The first two pass on their own, so the job keeps trying every tick.
 */
export type ProviderFault = 'unreachable' | 'busy' | 'needs_person';

/** Codes the switch's own embed call throws when its provider cannot embed at all. */
const PROVIDER_CANNOT_EMBED = new Set([
  'embedding_provider_inactive',
  'embedding_provider_no_base_url',
  'embedding_unsupported',
]);

/**
 * What Node and undici put on `code` when a connection could not be made, or
 * was lost before an answer. Not here: a request that timed out waiting for an
 * answer (`UND_ERR_HEADERS_TIMEOUT`, `UND_ERR_BODY_TIMEOUT`), which is the
 * document's (see {@link providerFault}).
 */
const NOT_CONNECTED_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ENETUNREACH',
  'ENETDOWN',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** A connection that was made, and lost before an answer. */
const DROPPED_CODES = new Set(['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'UND_ERR_SOCKET']);

/** Whether `err`, or anything that caused it, carries one of `codes`. */
function carriesCode(err: unknown, codes: ReadonlySet<string>): boolean {
  // Bounded: a cyclic `cause` chain must not spin the event loop.
  let node: unknown = err;
  for (let depth = 0; depth < 10 && node instanceof Error; depth++) {
    // An AggregateError (a host with several addresses) carries the code too.
    if ('code' in node && typeof node.code === 'string' && codes.has(node.code)) {
      return true;
    }
    node = node.cause;
  }
  return false;
}

/**
 * The provider's fault behind a failed embed call, or null when the failure is
 * the document's. Recording a provider's fault against every document would mark
 * each org finished with nothing embedded.
 *
 * A request that timed out waiting for its answer is the document's: one too
 * slow for its model would otherwise hold up every other for good, since the
 * same document would be tried first on every run. So is an answer that makes
 * no sense, and a refusal by the org's own approved providers, which is
 * recorded so the `Run` names it.
 */
export function providerFault(err: unknown): ProviderFault | null {
  if (err instanceof SpendCapExceededError) return 'needs_person';
  if (err instanceof ProviderCallRefusedError) {
    return err.reason === 'no_org_scope' ? 'needs_person' : null;
  }
  if (!(err instanceof ProviderError)) return null;
  if (PROVIDER_CANNOT_EMBED.has(err.code)) return 'needs_person';
  if (err.status === 401 || err.status === 403) return 'needs_person';
  // Voyage's own request timeout is marked retriable; the OpenAI client's is not.
  if (err.code === 'timeout') return null;
  if (err.retriable) return 'busy';
  if (err.status !== undefined) return null;
  return carriesCode(err, NOT_CONNECTED_CODES) || carriesCode(err, DROPPED_CODES)
    ? 'unreachable'
    : null;
}

/**
 * Whether a provider's fault ({@link providerFault}) could be one document's
 * doing after all: a host that crashes on a text, or a proxy that cuts off one
 * too large, drops the connection, and some local hosts answer 500 to a text
 * that is too long. Taken as the provider's, that document would be tried first
 * on every run and hold the switch up for good, so the job asks the host about
 * a short text before it decides.
 */
export function mayBeTheDocument(err: unknown): boolean {
  if (!(err instanceof ProviderError)) return false;
  return err.status === 500 || (err.status === undefined && carriesCode(err, DROPPED_CODES));
}
