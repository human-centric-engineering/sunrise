/**
 * LLM Provider Interface + Shared Helpers
 *
 * Defines the abstract `LlmProvider` contract implemented by
 * `AnthropicProvider` and `OpenAiCompatibleProvider`, plus the shared
 * resilience primitives (`fetchWithTimeout`, `withRetry`, `ProviderError`,
 * and timeout constants) used by every provider.
 *
 * Platform-agnostic: no Next.js imports, no globals beyond `fetch`,
 * `AbortController`, and `setTimeout`.
 */

import { logger } from '@/lib/logging';
import { describeFetchFailure } from '@/lib/errors/fetch-error';
import type {
  EmbedManyOptions,
  EmbedManyResult,
  EmbedOptions,
  LlmMessage,
  LlmOptions,
  LlmResponse,
  LlmUsage,
  ModelInfo,
  StreamChunk,
  TranscribeAudio,
  TranscribeChunk,
  TranscribeOptions,
  TranscribeResponse,
} from '@/lib/orchestration/llm/types';

/**
 * Default request timeout for cloud providers.
 *
 * 2 minutes covers reasoning models (gpt-5, o-series, claude opus extended
 * thinking) producing verbose structured JSON — the workload pattern that
 * shows up in workflow `llm_call` steps with large `__loop__` inputs or
 * many-object schemas. Aligned with the orchestrator step's own default
 * (`lib/orchestration/engine/executors/orchestrator.ts`) so a workflow
 * step and the LLM call inside it can't fight each other over timeout.
 *
 * Reference points: OpenAI/Anthropic SDK defaults are 10 minutes (too
 * generous — masks stuck calls); 30s (the previous value here) was too
 * aggressive — a single GPT-5 call analysing ~30 objects in JSON mode
 * routinely runs past it.
 */
export const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * How long each call of a provider's `testKey()` may take, the response body
 * included (§137 t-1056). Short: an org's save waits on it, and a host slow to
 * answer a probe is not one to wait two minutes on.
 */
export const KEY_TEST_TIMEOUT_MS = 15_000;

/**
 * A signal that aborts one key-test call after {@link KEY_TEST_TIMEOUT_MS}.
 * Passed to each SDK call, so the body is held to the limit too: the SDKs'
 * own `timeout` stops counting once the headers arrive.
 */
export function keyTestSignal(): AbortSignal {
  return AbortSignal.timeout(KEY_TEST_TIMEOUT_MS);
}

/**
 * A key no vendor issues, sent by `testKey()` beside the real one to learn
 * whether a call checks keys at all (§137 t-1056). Not a secret.
 */
export const KNOWN_WRONG_KEY = 'sunrise-key-check-not-a-real-key';

/** A vendor's answer that the key itself was refused: 401 or 403. */
export function refusesKey(status: number | undefined): boolean {
  return status === 401 || status === 403;
}

/**
 * A call that fails {@link KNOWN_WRONG_KEY} with this status checks keys: any
 * 4xx but a rate limit or a timeout. Not only 401 and 403: Gemini's and xAI's
 * OpenAI-compatible APIs refuse a wrong key with 400.
 */
export function refusedForTheKey(status: number | undefined): boolean {
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * Run a vendor call for its answer alone, for a key test: the HTTP status it
 * failed with (absent when it succeeded, or got no answer), and its message.
 */
export async function probeCall(
  call: () => Promise<unknown>
): Promise<{ status?: number; error?: string }> {
  try {
    await call();
    return {};
  } catch (err) {
    const failure = toProviderError(err, 'Key test call failed');
    return {
      ...(failure.status !== undefined ? { status: failure.status } : {}),
      error: failure.message,
    };
  }
}

/**
 * Timeout for local providers (Ollama, vLLM, llama.cpp).
 *
 * Local models on prosumer hardware are NOT instant — a 7B model
 * producing ~500 output tokens on an M-series Mac takes ~10–30s, and
 * larger models or quantised CPU inference can take longer. The
 * previous 10s value was tuned for "tiny model on fast hardware"
 * and broke every realistic local deployment.
 */
export const LOCAL_TIMEOUT_MS = 60_000;

/**
 * Floor on an `embedMany` BATCH request's timeout (t-740).
 *
 * A knowledge batch is up to 100 chunks, and a local model on CPU (Ollama's
 * nomic-embed-text, with a cold model load) can take well over the 60s chat
 * timeout for one. The knowledge embedder set no timeout at all before it
 * moved behind the provider manager, so a chat-sized timeout would fail
 * uploads that used to work.
 *
 * Not for a search query (`inputType: 'query'`, embedded inside a chat turn):
 * that keeps the row's own timeout, so a stalled host cannot hold a turn for
 * five minutes per attempt. Keyed on purpose, not on text count: a one-chunk
 * document is still ingestion. See {@link embeddingTimeoutMs}.
 */
export const EMBEDDING_BATCH_TIMEOUT_MS = 300_000;

/**
 * The timeout for one `embedMany` request: the row's own for a search query,
 * and at least {@link EMBEDDING_BATCH_TIMEOUT_MS} for anything else.
 */
export function embeddingTimeoutMs(
  rowTimeoutMs: number,
  inputType: 'document' | 'query' | undefined
): number {
  return inputType === 'query' ? rowTimeoutMs : Math.max(rowTimeoutMs, EMBEDDING_BATCH_TIMEOUT_MS);
}

/**
 * Default maximum retries on transient failures (after the initial
 * attempt). 2 retries → 3 total attempts. Matches the OpenAI and
 * Anthropic SDK defaults. With the longer per-attempt timeout above,
 * keeping retries low bounds the worst-case wall time (~6 min for
 * cloud, ~3 min for local).
 */
export const DEFAULT_MAX_RETRIES = 2;

/** Base delay between retries (ms); doubled each attempt with jitter. */
const RETRY_BASE_DELAY_MS = 500;

/** Upper bound on any single retry delay. */
const RETRY_MAX_DELAY_MS = 10_000;

/**
 * Result type for `LlmProvider.testConnection`.
 *
 * `ok: true` means we reached the provider and discovered at least one
 * model id. `error` carries a sanitised, human-readable reason on failure.
 */
export interface ProviderTestResult {
  ok: boolean;
  models: string[];
  error?: string;
}

/**
 * Abstract LLM provider interface.
 *
 * Every concrete provider (Anthropic, OpenAI-compatible, ...) must implement
 * this. Callers work purely against this interface so the chat handler,
 * workflow engine, and evaluation harness stay provider-agnostic.
 */
export interface LlmProvider {
  /** Name of the provider instance (matches `AiProviderConfig.name`). */
  readonly name: string;

  /** Whether this provider runs locally (affects timeouts and cost tracking). */
  readonly isLocal: boolean;

  /** Run a single non-streaming chat completion. */
  chat(messages: LlmMessage[], options: LlmOptions): Promise<LlmResponse>;

  /** Stream a chat completion as `StreamChunk`s. */
  chatStream(messages: LlmMessage[], options: LlmOptions): AsyncIterable<StreamChunk>;

  /**
   * Generate an embedding vector for a single text.
   *
   * @deprecated Use {@link embedMany}. This cannot say which model or
   * dimension to use, or report usage, so knowledge ingestion never called
   * it. Kept for fork provider classes and the admin test-model route;
   * removed at the next MAJOR.
   */
  embed(text: string, options?: EmbedOptions): Promise<number[]>;

  /**
   * Embed a batch of texts with a caller-chosen model and dimension.
   *
   * This is how knowledge ingestion and search reach an embedding vendor
   * (t-740). They go through the provider manager like every other vendor
   * call, so the in-flight Proxy counts them and a call-time gate can see
   * them. Optional so a provider class written against the older contract
   * still compiles; a provider without it cannot be used for knowledge
   * embedding, and the embedder says so rather than falling back to
   * {@link embed}, which could return vectors of the wrong width.
   *
   * Must return plain `number[]` vectors in input order, send `dimensions`
   * only when `options.dimensions` is set, and refuse redirects.
   */
  embedMany?(texts: string[], options: EmbedManyOptions): Promise<EmbedManyResult>;

  /**
   * Discover the models this provider can serve.
   *
   * For cloud providers this is a curated list; for OpenAI-compatible
   * hosts it calls the remote `/models` endpoint.
   */
  listModels(): Promise<ModelInfo[]>;

  /**
   * Ping the provider to confirm connectivity and authentication.
   * Never throws — returns `{ ok: false, error }` on failure so callers
   * can surface provider health without wrapping every call.
   */
  testConnection(): Promise<ProviderTestResult>;

  /**
   * Check the client's key alone, with a call the vendor authenticates
   * (§137 t-1056): `ok: false` when the vendor refuses the key. Used before an
   * org's own key is saved (`testProviderKey`), where a check a host answers
   * for any key would store a key that then fails on the org's first call.
   * Never throws. Optional: a provider without it is tested with
   * `testConnection()`. `models` may be empty when the check lists none.
   */
  testKey?(): Promise<ProviderTestResult>;

  /**
   * Transcribe audio bytes to text. Optional — providers without an
   * audio surface (e.g. Anthropic, plain Ollama) simply omit it. The
   * routing layer (`getAudioProvider` in `provider-manager.ts`) filters
   * to providers whose `AiProviderModel.capabilities` row includes
   * `'audio'`, so callers can rely on this method being defined when
   * a model with that capability is selected.
   */
  transcribe?(audio: TranscribeAudio, options: TranscribeOptions): Promise<TranscribeResponse>;

  /**
   * Stream a transcription as `TranscribeChunk`s — the streaming analogue
   * of {@link transcribe}, mirroring the `chat` → `chatStream` split.
   *
   * Optional and rarely implemented natively: the only batch STT provider
   * today (OpenAI-compatible Whisper) has no streaming transcription API, so
   * most providers omit this. Callers should go through `streamTranscription`
   * (`@/lib/orchestration/llm/transcribe-stream`), which adapts the batch
   * `transcribe` result into a single `final` + `done` stream when this is
   * absent. A provider that genuinely supports low-latency interim
   * transcripts (e.g. Deepgram, AssemblyAI) implements this directly to emit
   * `partial` chunks as audio arrives.
   */
  transcribeStream?(
    audio: TranscribeAudio,
    options: TranscribeOptions
  ): AsyncIterable<TranscribeChunk>;
}

/**
 * Structured error thrown by providers and helpers.
 *
 * `retriable` is consulted by {@link withRetry}; `status` carries the
 * upstream HTTP status when known, and `code` is a stable short string
 * suitable for logging.
 */
export class ProviderError extends Error {
  public readonly code: string;
  public readonly status?: number;
  public readonly retriable: boolean;
  public readonly cause?: unknown;
  /**
   * Tokens the provider billed for the call this error ended.
   *
   * Set by the truncation guards, where the request genuinely consumed a full
   * cap's worth of output before failing — the largest single charge a turn
   * can incur, and one that used to vanish with the response when the guard
   * threw. Callers that log cost should fold it in on their error paths.
   *
   * Absent for errors raised before the model produced anything (bad schema,
   * auth, connection), and absent when the provider reported no usage.
   */
  public readonly usage?: LlmUsage;

  constructor(
    message: string,
    options: {
      code?: string;
      status?: number;
      retriable?: boolean;
      cause?: unknown;
      usage?: LlmUsage;
    } = {}
  ) {
    super(message);
    this.name = 'ProviderError';
    this.code = options.code ?? 'provider_error';
    if (options.status !== undefined) this.status = options.status;
    this.retriable = options.retriable ?? false;
    if (options.cause !== undefined) this.cause = options.cause;
    if (options.usage !== undefined) this.usage = options.usage;
  }
}

/**
 * The code every provider-policy refusal carries: the call-time gate's
 * `ProviderCallRefusedError`, a workflow step's pre-check, and the
 * `ExecutorError` that wraps either (§120 t-741). One constant, because the
 * engine recognises a refusal by this code alone — a second spelling would
 * quietly make a refusal retriable again.
 */
export const PROVIDER_NOT_PERMITTED = 'provider_not_permitted';

/**
 * The code a refusal by the LLM privacy stage carries (§127,
 * `PrivacyRefusedError` in `privacy-stage.ts`). A request fault: the same
 * policy refuses on a retry and at every other provider, and it says nothing
 * about the provider's health.
 */
export const PRIVACY_REFUSED = 'privacy_refused';

/**
 * The code a `block`-mode refusal carries (§127): the call contained personal
 * data and the policy says to send none. Apart from {@link PRIVACY_REFUSED}
 * because the remedy differs: the user can remove the details and try again,
 * where every other refusal needs an administrator. A request fault for the
 * same reasons.
 */
export const PRIVACY_BLOCKED = 'privacy_blocked';

/**
 * The code a refusal for confidential content carries (§130): the call held
 * content of a group whose policy is `block`, or whose policy does not permit
 * this provider (`approved_only`, `local_only`). Apart from
 * {@link PRIVACY_BLOCKED} because the reader is told something different, and
 * like it because the reader can carry on: the refused turn, and an earlier
 * message that held the content, are left out of what later turns send. A
 * request fault for the same reasons.
 */
export const PRIVACY_CONFIDENTIAL = 'privacy_confidential';

/**
 * The codes a monthly spend-cap refusal carries (§110 t-788): the call-time
 * gate's `SpendCapExceededError` (`spend-caps.ts`), and the chat handler's own
 * refusal before a turn starts, which uses the same words for the same cap.
 * `agent` is the agent's own cap, which the gate enforces only for a chat turn
 * that holds paid calls for it (`withPaidCallHold`). `balance` is an org's
 * prepaid balance below the app's reserve (§144 t-1216), refused for new work
 * only: work already admitted finishes. `unrated` is a call on a model the
 * org's price list has no rate for, charged per native token with no fallback
 * markup, so the call has no price (§144 t-1224); refused inside admitted work
 * too.
 */
export const SPEND_CAP_CODES = {
  agent: 'budget_exceeded',
  org: 'org_budget_exceeded',
  global: 'global_budget_exceeded',
  balance: 'balance_too_low',
  unrated: 'model_unrated',
} as const;

/**
 * `ProviderError` codes describing a fault in the REQUEST rather than in the
 * provider — the same cap, the same schema, the same rejection at any vendor.
 *
 * Callers use this to decide not to re-run something that cannot succeed:
 * `streamChat` skips provider failover, and the engine's executors mark the
 * `ExecutorError` non-retriable so a step's `retry` strategy stops.
 *
 * **Do not replace this with the `retriable` flag.** They answer different
 * questions and the flag is far broader than it looks: `toProviderError` sets
 * `retriable` only when it can read a retriable HTTP status, so a connection
 * reset or a read timeout — which carry no status — comes through as
 * `provider_error` with `retriable: false`, as does anything using
 * `ProviderError`'s own default. Gating retry on the flag would stop a
 * workflow step retrying an ordinary network blip, and stop a chat turn
 * failing over from a provider whose key has gone stale, both of which are
 * exactly what those mechanisms are for.
 *
 * Keep it narrow, and add only codes that are deterministic for the request.
 * `invalid_schema` is the obvious next member; it is held back to #592 with
 * the rest of the failover-policy work rather than shipped untested here.
 */
//
// `provider_not_permitted` is the call-time gate's refusal (§120 t-741,
// `ProviderCallRefusedError`). Deterministic in the sense that matters: the
// policy gives the same answer on every retry, and failing over to another
// provider is the reroute the gate exists to rule out. It is also not evidence
// about the provider's health, so it must never reach a circuit breaker — at
// `multi`, one org's refusal would otherwise open the circuit for every org.
//
// `privacy_refused`, `privacy_blocked` and `privacy_confidential` are the
// privacy stage's refusals (§127, §130): its policy gives the same answer on a
// retry, and it is not about the provider's health either, so it must never
// reach a circuit breaker. `privacy_confidential` under a policy that permits
// some providers (`approved_only`, `local_only`) is NOT the same at every
// provider: a trusted or local fallback would take the call. It is still a
// request fault, because failing over mid-turn would count it against the
// breaker's provider and reuse the primary's model id; moving a flagged turn
// to a permitted model happens at the turn's start instead (§130 t-1038).
//
// The spend-cap codes are the same kind of answer (§110 t-788): a cap that has
// been reached stays reached on a retry, and every other paid provider is held
// to the same cap. Nor is a reached cap anything to do with the provider's
// health. A LOCAL provider is exempt from the caps, so it is the one failover
// that can help; provider selection makes it, by skipping each paid candidate
// the caps refuse (`getProviderWithFallbacks`, chat's mid-stream failover),
// rather than this code permitting a failover that would only meet the same
// refusal at the next paid provider.
const REQUEST_FAULT_CODES = new Set<string>([
  'truncated_no_output',
  PROVIDER_NOT_PERMITTED,
  PRIVACY_REFUSED,
  PRIVACY_BLOCKED,
  PRIVACY_CONFIDENTIAL,
  ...Object.values(SPEND_CAP_CODES),
]);

/**
 * Whether `err` is a {@link REQUEST_FAULT_CODES} `ProviderError` — i.e. a
 * failure that re-running, re-routing or failing over cannot fix.
 */
export function isRequestFault(err: unknown): err is ProviderError {
  return err instanceof ProviderError && isRequestFaultCode(err.code);
}

/**
 * {@link isRequestFault} for a caller that has only the code: one that read
 * the failure off a chat stream's `error` event, where the `ProviderError`
 * itself does not survive (the `judge_call` step, §77 t-747).
 */
export function isRequestFaultCode(code: string): boolean {
  return REQUEST_FAULT_CODES.has(code);
}

/**
 * Narrow an unknown error to a `ProviderError`. Preserves status codes
 * from SDK errors (`@anthropic-ai/sdk` and `openai` both expose a
 * `status` property on their error classes).
 */
export function toProviderError(err: unknown, fallbackMessage: string): ProviderError {
  if (err instanceof ProviderError) return err;

  if (err instanceof Error) {
    const status = extractStatus(err);
    const retriable = status !== undefined && isRetriableStatus(status);
    return new ProviderError(err.message || fallbackMessage, {
      code: status !== undefined ? `http_${status}` : 'provider_error',
      ...(status !== undefined ? { status } : {}),
      retriable,
      cause: err,
    });
  }

  return new ProviderError(fallbackMessage, { cause: err });
}

/**
 * {@link toProviderError}, plus whatever the call had already been billed for.
 *
 * For a stream that dies part-way through. The adapters track `inputTokens` /
 * `outputTokens` as chunks arrive, so at the moment they throw they know what
 * the provider has charged for — and the plain `toProviderError` path drops it,
 * which is the half of #592 that survived #593. The model produced output; the
 * vendor bills for it; only the `done` chunk that never arrived was going to
 * tell us how much.
 *
 * **Zero is not "free", it is "unknown", so zeroed usage is dropped.** An
 * OpenAI-compatible stream reports usage in a final chunk (via
 * `stream_options.include_usage`), so an error before that leaves both counts
 * at 0 — and a zeroed `AiCostLog` row would tell the dashboard the turn cost
 * nothing, which is a worse answer than no row. Anthropic sets `inputTokens` at
 * `message_start` and updates `outputTokens` on every `message_delta`, so its
 * mid-stream errors do carry real numbers.
 *
 * An error that already carries usage keeps it: the truncation guards attach
 * exactly what the provider reported, which beats anything reconstructed here.
 */
export function toProviderErrorWithUsage(
  err: unknown,
  fallbackMessage: string,
  usage: LlmUsage
): ProviderError {
  const base = toProviderError(err, fallbackMessage);
  if (base.usage || (usage.inputTokens <= 0 && usage.outputTokens <= 0)) return base;

  const rebuilt = new ProviderError(base.message, {
    code: base.code,
    ...(base.status !== undefined ? { status: base.status } : {}),
    retriable: base.retriable,
    // Every `toProviderError` branch that CONSTRUCTS an error already sets
    // `cause`; the only branch that does not is the one returning its input
    // untouched, where there is no wrapped error to point at. So `base.cause`
    // is the whole answer — an `?? err` fallback would be unreachable.
    cause: base.cause,
    usage,
  });
  // Carry the original stack across. Without this the rebuilt error points at
  // this helper rather than the adapter loop that threw, so
  // `log.error('Streaming chat handler crashed', err)` and the span exception
  // both lose the throw site — the one thing an operator opens them for.
  if (base.stack) rebuilt.stack = base.stack;
  return rebuilt;
}

/**
 * Per-request overrides accepted as the second argument by both
 * `@anthropic-ai/sdk` and `openai` (`RequestOptions` in each).
 */
export interface ProviderRequestOptions {
  timeout?: number;
  signal?: AbortSignal;
}

/**
 * Translate the per-call `timeoutMs` / `signal` from `LlmOptions` into the
 * request-options argument the SDKs take.
 *
 * Returns `undefined` when the caller supplied neither, so the client's
 * construction-time timeout (`DEFAULT_TIMEOUT_MS` / `LOCAL_TIMEOUT_MS`, or the
 * provider's configured override) still applies. Passing `{}` would be
 * equivalent, but the explicit `undefined` keeps "caller said nothing" and
 * "caller asked for the default" distinguishable at the call site.
 *
 * `timeoutMs` is a per-request cap on the whole HTTP exchange, so a caller that
 * needs several minutes — live document extraction on a reasoning model is the
 * case that surfaced this — gets what it asked for rather than the client
 * default. Note that `withRetry` wraps the non-streaming paths: the timeout
 * bounds each attempt, not the retry sequence as a whole.
 */
export function buildRequestOptions(options: LlmOptions): ProviderRequestOptions | undefined {
  const requestOptions: ProviderRequestOptions = {};
  if (options.timeoutMs !== undefined) requestOptions.timeout = options.timeoutMs;
  if (options.signal !== undefined) requestOptions.signal = options.signal;
  return Object.keys(requestOptions).length > 0 ? requestOptions : undefined;
}

/**
 * `fetch` wrapper that attaches an `AbortController` for a hard timeout
 * and transparently links any caller-supplied `AbortSignal`.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  externalSignal?: AbortSignal
): Promise<Response> {
  const controller = new AbortController();
  const onExternalAbort = (): void => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      throw new ProviderError('request aborted', { code: 'aborted', retriable: false });
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => controller.abort(new Error('request timeout')), timeoutMs);
  try {
    // Refuse redirects (#635). Measured rather than taken from the issue, which
    // said "every LLM completion goes through here": it does not. Completions
    // use the `openai` SDK client in `openai-compatible.ts`. The production
    // callers are `model-registry.ts` (OpenRouter's model list, a fixed host)
    // and `voyage.ts`. Voyage's `embedMany` posts knowledge text to the row's
    // configured `baseUrl` when one is set (t-740), so this IS
    // operator-controlled now; the provider manager SSRF-checks that URL at
    // build time, and this refusal covers every hop after the first.
    //
    // It would be set anyway because this is an exported, generic wrapper: a
    // wrapper that silently follows is exactly the shape #534's sweep missed.
    //
    // After the spread, not before: no caller passes `redirect` today, and one
    // that wants to follow should use `fetchRevalidatingRedirects` rather than
    // opt out of the check per-call.
    return await fetch(url, { ...init, redirect: 'error', signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted) {
      const reason: unknown = controller.signal.reason;
      const isTimeout = reason instanceof Error && reason.message === 'request timeout';
      throw new ProviderError(
        isTimeout ? `request timed out after ${timeoutMs}ms` : 'request aborted',
        {
          code: isTimeout ? 'timeout' : 'aborted',
          retriable: isTimeout,
          cause: err,
        }
      );
    }
    // undici renders a refused redirect, a DNS miss and a connection reset
    // alike as a bare `TypeError: fetch failed`, with the reason on `cause` —
    // and `toProviderError` takes `err.message || fallback`, so the bare form
    // is what a caller ends up logging. Describe it first.
    //
    // The description also reduces any URL the message quotes (#953), so it
    // differs from `err.message` when there is a cause to add OR a URL to
    // reduce. Either way this is a rejection from `fetch()` itself, which
    // carries no `.status`, so nothing is lost from `extractStatus`. The
    // original is not kept as `cause`: its message is the unreduced one. Its
    // error code is (`ECONNREFUSED`), for a caller that must tell a host that
    // does not answer from any other failure without reading the words (t-1285).
    const described = describeFetchFailure(err);
    throw toProviderError(
      err instanceof Error && described !== err.message
        ? withCodeOf(new Error(described), err.cause)
        : err,
      'fetch failed'
    );
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

/** `err` with the error code `cause` carries, when it carries one. */
function withCodeOf(err: Error, cause: unknown): Error {
  const code = cause instanceof Error && 'code' in cause ? cause.code : undefined;
  return typeof code === 'string' ? Object.assign(err, { code }) : err;
}

/** HTTP status codes that merit a retry. */
function isRetriableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status < 600);
}

/** Pull a status code off common SDK error shapes. */
function extractStatus(err: Error): number | undefined {
  const candidate = (err as unknown as { status?: unknown }).status;
  return typeof candidate === 'number' ? candidate : undefined;
}

/** Options controlling `withRetry`. */
export interface WithRetryOptions {
  maxRetries?: number;
  isLocal?: boolean;
  signal?: AbortSignal;
  /** Descriptor used in logs only. */
  operation?: string;
}

/**
 * Run `fn`, retrying on retriable `ProviderError`s with exponential
 * backoff and jitter. Honours caller `AbortSignal` and the "no 5xx
 * retry for local providers" rule from the orchestration spec.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  options: WithRetryOptions = {}
): Promise<T> {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const isLocal = options.isLocal ?? false;
  const signal = options.signal;
  const op = options.operation ?? 'llm request';

  let attempt = 0;
  // Loop control is via return / throw.
  for (;;) {
    if (signal?.aborted) {
      throw new ProviderError('request aborted', { code: 'aborted', retriable: false });
    }

    try {
      return await fn();
    } catch (rawErr) {
      const err =
        rawErr instanceof ProviderError ? rawErr : toProviderError(rawErr, `${op} failed`);

      // Non-retriable errors propagate immediately.
      if (!err.retriable) throw err;
      // Local providers don't retry 5xx — restart won't help.
      if (isLocal && err.status !== undefined && err.status >= 500 && err.status < 600) throw err;
      // Out of retries.
      if (attempt >= maxRetries) throw err;

      const delay = computeBackoffDelay(attempt);
      logger.warn('LLM request retriable failure, backing off', {
        operation: op,
        attempt: attempt + 1,
        maxRetries,
        status: err.status,
        code: err.code,
        delayMs: delay,
      });

      await sleep(delay, signal);
      attempt += 1;
    }
  }
}

function computeBackoffDelay(attempt: number): number {
  const base = RETRY_BASE_DELAY_MS * 2 ** attempt;
  const capped = Math.min(base, RETRY_MAX_DELAY_MS);
  // +/- 25% jitter.
  const jitter = capped * 0.25 * (Math.random() * 2 - 1);
  return Math.max(0, Math.round(capped + jitter));
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ProviderError('request aborted', { code: 'aborted', retriable: false }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new ProviderError('request aborted', { code: 'aborted', retriable: false }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
