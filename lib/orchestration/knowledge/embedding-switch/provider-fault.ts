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

import { APIConnectionTimeoutError } from 'openai';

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

/** What Node and undici put on `code` when a connection could not be made. */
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

/** A request that was taken and not answered in time, as undici and Voyage's client say it. */
const TIMED_OUT_CODES = new Set(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'timeout']);

/** OpenAI's 429 for an account with no credit left: it stays until someone pays. */
const OUT_OF_CREDIT_CODES = new Set(['insufficient_quota', 'billing_hard_limit_reached']);

/** Whether `err`, or anything that caused it, satisfies `test`. */
function someCause(err: unknown, test: (node: Error) => boolean): boolean {
  // Bounded: a cyclic `cause` chain must not spin the event loop.
  let node: unknown = err;
  for (let depth = 0; depth < 10 && node instanceof Error; depth++) {
    if (test(node)) return true;
    node = node.cause;
  }
  return false;
}

/** Whether `err`, or anything that caused it, carries one of `codes` (an AggregateError has one too). */
function carriesCode(err: unknown, codes: ReadonlySet<string>): boolean {
  return someCause(
    err,
    (node) => 'code' in node && typeof node.code === 'string' && codes.has(node.code)
  );
}

/** Taken by the host, or nearly, and no answer came: dropped, or waited for too long. */
function wentUnanswered(err: ProviderError): boolean {
  return (
    carriesCode(err, DROPPED_CODES) ||
    carriesCode(err, TIMED_OUT_CODES) ||
    someCause(err, (node) => node instanceof APIConnectionTimeoutError)
  );
}

/**
 * The provider's fault behind a failed embed call, or null when the failure is
 * the document's. Recording a provider's fault against every document would mark
 * each org finished with nothing embedded.
 *
 * An answer that makes no sense is the document's, and so is a refusal by the
 * org's own approved providers, which is recorded so the `Run` names it. Some of
 * the faults below can be the document's after all: see {@link mayBeTheDocument}.
 */
export function providerFault(err: unknown): ProviderFault | null {
  if (err instanceof SpendCapExceededError) return 'needs_person';
  if (err instanceof ProviderCallRefusedError) {
    return err.reason === 'no_org_scope' ? 'needs_person' : null;
  }
  if (!(err instanceof ProviderError)) return null;
  if (PROVIDER_CANNOT_EMBED.has(err.code)) return 'needs_person';
  if (err.status === 401 || err.status === 403) return 'needs_person';
  if (err.status === 429 && carriesCode(err, OUT_OF_CREDIT_CODES)) return 'needs_person';
  if (err.status !== undefined) return err.retriable ? 'busy' : null;
  if (carriesCode(err, NOT_CONNECTED_CODES) || wentUnanswered(err)) return 'unreachable';
  return err.retriable ? 'busy' : null;
}

/**
 * Whether a provider's fault ({@link providerFault}) could be one document's
 * doing after all. A host that crashes on a text, or a proxy that cuts off one
 * too large, drops the connection; a text too slow for the model times out; some
 * local hosts answer 500 to one that is too long. Taken as the provider's, that
 * document would be tried first on every run and hold the switch up for good;
 * taken as the document's, a host that is down or hangs would fail every one.
 * So the job asks the host about a short text before it decides.
 */
export function mayBeTheDocument(err: unknown): boolean {
  if (!(err instanceof ProviderError)) return false;
  return err.status === 500 || (err.status === undefined && wentUnanswered(err));
}

/**
 * Whether a failed call got an answer from the host. Not one refused on this
 * side: a spend cap, or a provider the org may not use, says nothing of the host.
 */
export function hostAnswered(err: unknown): boolean {
  return err instanceof ProviderError && err.status !== undefined;
}
