/**
 * A privacy detector that asks an HTTP service, from config alone (§128 t-1247).
 *
 * An app that sends text to a detection service (a Presidio container, a cloud
 * PII API behind a small shim) writes a config, not an adapter:
 *
 * ```typescript
 * // lib/app/privacy-adapters.ts
 * registerPrivacyDetector(
 *   createHttpPrivacyDetector({
 *     id: 'app.presidio',
 *     url: 'http://presidio:3000/detect',
 *     egress: 'self_hosted',
 *     entityTypes: ['PERSON', 'EMAIL'],
 *     offsets: 'code_points',
 *     typeMap: { EMAIL_ADDRESS: 'EMAIL' },
 *   }),
 *   { required: true, timeoutMs: 800 }
 * );
 * ```
 *
 * **The contract.** `POST url` with JSON `{ "text": "…" }`, plus `"language"`
 * when the config names one. An `external` service is sent that and nothing
 * else: the runner already withholds the call's known values from it. The
 * answer is JSON `{ "spans": [{ "type", "start", "end", "confidence" }] }`;
 * anything else is a malformed result. Offsets are converted from code points
 * when the config says the service counts in them, BEFORE the runner
 * validates them, so the mistake the spec warns every adapter author about
 * cannot be made through this one. A type is renamed through `typeMap` first;
 * a span of a type the config did not declare is dropped, not an error, since
 * a service usually finds more kinds than an app asks for.
 *
 * **Where it may send.** The address is checked when the factory is called
 * and again at every call: `external` must be a public `https:` address;
 * `self_hosted` may be loopback or on the private network. Every connection
 * goes through a safe dispatcher, so the address a hostname resolves to meets
 * the same rule at connect time, and link-local and cloud metadata addresses
 * are never reachable. Redirects are refused, not followed. Not the
 * `ORCHESTRATION_ALLOWED_HOSTS` allowlist, which governs model-driven calls:
 * the sixth plane in `lib/orchestration/http/allowlist.ts`.
 *
 * **What it never reveals.** The key is read from the environment variable
 * the config names, at each call, and is never part of a log line or an
 * error; nor is the request text or the service's answer. An error says which
 * detector failed and how (a status, "could not reach"), and the runner logs
 * only its class name.
 *
 * Whether an `external` service may be called for an org at all is not this
 * module's question: the runner asks the org's approval before every call
 * (`isPrivacyServiceApproved`).
 *
 * @see .context/privacy/llm-privacy-layer.md — *The HTTP detector*
 */
import { z } from 'zod';
import { createSafeDispatcher } from '@/lib/security/safe-dispatcher';
import { checkSafeProviderUrl, type SafeUrlCheckOptions } from '@/lib/security/safe-url';
import { MalformedSpansError } from '@/lib/privacy/adapters/spans';
import {
  ENTITY_TYPE_PATTERN,
  type AdapterHealth,
  type DetectedSpan,
  type PrivacyDetector,
} from '@/lib/privacy/adapters/types';
import { jurisdictionSchema } from '@/lib/validations/tenancy';

/** The most bytes a service's answer may hold; a longer one is malformed and not read further. */
export const HTTP_DETECTOR_MAX_RESPONSE_BYTES = 1_048_576;

/** How long `health()` waits for the health address. */
export const HTTP_DETECTOR_HEALTH_TIMEOUT_MS = 5_000;

/** What an app writes to get a detector that asks an HTTP service. */
export interface HttpPrivacyDetectorConfig {
  /** The detector's id: unique, and not starting `core.`. */
  id: string;
  /** Where the text is POSTed. */
  url: string;
  /** `self_hosted` (a service you run) or `external` (another company). Never `in_process`. */
  egress: 'self_hosted' | 'external';
  /** Where the service processes data, e.g. `'UK'`, `'EU'`. Required for `external`. */
  jurisdiction?: string;
  /** Every type it may report, after `typeMap`. */
  entityTypes: readonly string[];
  /**
   * What the service's `start` and `end` count: `utf16` (JavaScript string
   * indices) or `code_points` (Python's, and most services'). No default: a
   * wrong guess masks the wrong text.
   */
  offsets: 'utf16' | 'code_points';
  /**
   * The service's key: the NAME of the environment variable holding it (never
   * the key), the header it goes in, and an optional prefix (`'Bearer '`).
   */
  key?: { env: string; header: string; prefix?: string };
  /** The service's type names to Sunrise's (`{ EMAIL_ADDRESS: 'EMAIL' }`). Unmapped names pass as they are. */
  typeMap?: Readonly<Record<string, string>>;
  /** Sent as `language` with every request, for a service that needs one. */
  language?: string;
  /** If set, `health()` GETs it and reports ok on a 2xx. */
  healthUrl?: string;
}

/** Thrown by the detector. Its message names the detector and never holds text, a key or an answer. */
export class HttpDetectorError extends Error {
  constructor(id: string, what: string) {
    super(`privacy detector ${id}: ${what}`);
    this.name = 'HttpDetectorError';
  }
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// RFC 9110 token characters.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const configSchema = z
  .object({
    id: z.string().min(1),
    url: z.string().min(1),
    egress: z.enum(['self_hosted', 'external']),
    jurisdiction: jurisdictionSchema.optional(),
    entityTypes: z.array(z.string().regex(ENTITY_TYPE_PATTERN)).min(1),
    offsets: z.enum(['utf16', 'code_points']),
    key: z
      .object({
        env: z.string().regex(ENV_NAME),
        header: z.string().regex(HEADER_NAME),
        prefix: z.string().max(32).optional(),
      })
      .strict()
      .optional(),
    typeMap: z.record(z.string().min(1), z.string().regex(ENTITY_TYPE_PATTERN)).optional(),
    language: z.string().min(1).max(35).optional(),
    healthUrl: z.string().min(1).optional(),
  })
  .strict();

const responseSchema = z.object({
  spans: z.array(
    z.object({
      type: z.string(),
      start: z.number().int().nonnegative(),
      end: z.number().int().nonnegative(),
      confidence: z.number(),
    })
  ),
});

/** The safe-URL rule for each egress. */
function addressRule(egress: HttpPrivacyDetectorConfig['egress']): SafeUrlCheckOptions {
  return egress === 'external' ? {} : { allowLoopback: true, allowPrivateNetwork: true };
}

/**
 * Why `url` may not be sent to, or `null` when it may. Words only, never the
 * address: a URL can carry a key in its query.
 */
function refuseAddress(url: string, egress: HttpPrivacyDetectorConfig['egress']): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'its address is not a valid URL';
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return 'its address must not carry credentials; name the key with `key`';
  }
  if (egress === 'external' && parsed.protocol !== 'https:') {
    return 'an external service must be reached over https';
  }
  const check = checkSafeProviderUrl(url, addressRule(egress));
  if (!check.ok) {
    return egress === 'external'
      ? 'an external service must be at a public address'
      : 'its address is not one this app may reach (link-local, cloud metadata or not http/https)';
  }
  return null;
}

/**
 * A table from code-point index to UTF-16 index, one entry per code point
 * plus one for the end, so an exclusive `end` converts too.
 */
function codePointIndex(text: string): number[] {
  const table: number[] = [];
  let utf16 = 0;
  for (const char of text) {
    table.push(utf16);
    utf16 += char.length;
  }
  table.push(utf16);
  return table;
}

/** Stop reading a body; a failure to stop changes nothing the caller does. */
async function discard(body: { cancel(): Promise<void> } | null | undefined): Promise<void> {
  try {
    await body?.cancel();
  } catch {
    // Already closed or errored: there is nothing left to read either way.
  }
}

/** The body, read up to the cap; past it, the rest is not read. */
async function readCapped(res: Response, id: string): Promise<string> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > HTTP_DETECTOR_MAX_RESPONSE_BYTES) {
    await discard(res.body);
    throw new MalformedSpansError(id, 'the answer is larger than the size cap');
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > HTTP_DETECTOR_MAX_RESPONSE_BYTES) {
      await discard(reader);
      throw new MalformedSpansError(id, 'the answer is larger than the size cap');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Make a detector that asks an HTTP service, from config alone. Call it
 * inside `initAppPrivacyAdapters()` and pass the result to
 * `registerPrivacyDetector()`.
 *
 * Throws on a bad config — a missing or invalid field, an `external` service
 * with no jurisdiction or not at a public `https:` address, a `typeMap` that
 * names an undeclared type. Inside the init that refuses every call until it
 * is fixed, as any bad registration does. The key's variable is read at each
 * call, so a missing one fails that call, not the registration.
 */
export function createHttpPrivacyDetector(config: HttpPrivacyDetectorConfig): PrivacyDetector {
  const parsed = configSchema.safeParse(config);
  const label = typeof config?.id === 'string' && config.id !== '' ? config.id : '(no id)';
  if (!parsed.success) {
    // Paths only: a value in the config may be an address with a key in it.
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || '(root)'))];
    throw new Error(
      `privacy detector ${label}: invalid HTTP detector config (${fields.join(', ')})`
    );
  }
  const cfg = parsed.data;
  const { id, egress, offsets, key, typeMap, language } = cfg;
  if (egress === 'external' && cfg.jurisdiction === undefined) {
    throw new Error(
      `privacy detector ${id}: an external service must declare its jurisdiction, the country or region it processes data in`
    );
  }
  for (const [address, which] of [
    [cfg.url, 'url'],
    [cfg.healthUrl, 'healthUrl'],
  ] as const) {
    if (address === undefined) continue;
    const refused = refuseAddress(address, egress);
    if (refused) throw new Error(`privacy detector ${id}: ${which}: ${refused}`);
  }
  const declared = new Set(cfg.entityTypes);
  for (const target of Object.values(typeMap ?? {})) {
    if (!declared.has(target)) {
      throw new Error(
        `privacy detector ${id}: typeMap names ${target}, which entityTypes does not`
      );
    }
  }
  // Own keys only: a service type named `constructor` must not find Object's.
  const rename = (type: string): string =>
    typeMap && Object.hasOwn(typeMap, type) ? typeMap[type] : type;

  // Made on first use, then reused for this detector's connections.
  let dispatcher: ReturnType<typeof createSafeDispatcher> | undefined;
  const connect = () => (dispatcher ??= createSafeDispatcher(addressRule(egress)));

  function headers(json: boolean): Record<string, string> {
    const out: Record<string, string> = json
      ? { 'content-type': 'application/json', accept: 'application/json' }
      : {};
    if (!key) return out;
    const value = process.env[key.env];
    if (!value) throw new HttpDetectorError(id, `the environment variable ${key.env} is not set`);
    out[key.header] = `${key.prefix ?? ''}${value}`;
    return out;
  }

  async function send(url: string, init: RequestInit): Promise<Response> {
    // Again at each call: the address is config, and config is code an app
    // can change between deploys without calling the factory again.
    if (refuseAddress(url, egress) !== null) {
      throw new HttpDetectorError(id, 'its address is not one it may send to');
    }
    try {
      // Redirects refused: a hop would be an address nothing checked.
      return await fetch(
        url,
        Object.assign({ ...init, redirect: 'error' as const }, { dispatcher: connect() })
      );
    } catch {
      // Not the cause: it may quote the address. A timeout or an abandoned
      // call lands here too; the runner has already settled it as such.
      throw new HttpDetectorError(id, 'could not reach the service, or it redirected');
    }
  }

  const detector: PrivacyDetector = {
    id,
    egress,
    ...(cfg.jurisdiction !== undefined ? { jurisdiction: cfg.jurisdiction } : {}),
    entityTypes: cfg.entityTypes,
    async detect(input, ctx): Promise<readonly DetectedSpan[]> {
      const body = JSON.stringify(
        language === undefined ? { text: input.text } : { text: input.text, language }
      );
      const res = await send(cfg.url, {
        method: 'POST',
        headers: headers(true),
        body,
        signal: ctx.signal,
      });
      if (!res.ok) {
        await discard(res.body);
        throw new HttpDetectorError(id, `the service answered HTTP ${res.status}`);
      }
      let raw: string;
      try {
        raw = await readCapped(res, id);
      } catch (err) {
        if (err instanceof MalformedSpansError) throw err;
        // The connection failed mid-answer: a fault, not a contract breach.
        throw new HttpDetectorError(id, 'the answer was cut off');
      }
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        throw new MalformedSpansError(id, 'the answer is not JSON');
      }
      const answer = responseSchema.safeParse(json);
      if (!answer.success) {
        throw new MalformedSpansError(
          id,
          'the answer is not { spans: [{ type, start, end, confidence }] }'
        );
      }
      const table = offsets === 'code_points' ? codePointIndex(input.text) : null;
      const spans: DetectedSpan[] = [];
      for (const { type, start, end, confidence } of answer.data.spans) {
        const named = rename(type);
        // A service finds what it finds; the app said which of it it wants.
        // Rejecting the whole answer for one extra type would lose the rest.
        if (!declared.has(named)) continue;
        if (table && (start >= table.length || end >= table.length)) {
          throw new MalformedSpansError(id, 'a span ends past the text');
        }
        spans.push({
          type: named,
          start: table?.[start] ?? start,
          end: table?.[end] ?? end,
          confidence,
        });
      }
      return spans;
    },
  };

  if (cfg.healthUrl !== undefined) {
    const healthUrl = cfg.healthUrl;
    detector.health = async (): Promise<AdapterHealth> => {
      try {
        const res = await send(healthUrl, {
          method: 'GET',
          headers: headers(false),
          signal: AbortSignal.timeout(HTTP_DETECTOR_HEALTH_TIMEOUT_MS),
        });
        await discard(res.body);
        return res.ok
          ? { ok: true }
          : { ok: false, detail: `The service answered HTTP ${res.status}` };
      } catch (err) {
        return {
          ok: false,
          detail:
            err instanceof HttpDetectorError
              ? err.message.replace(`privacy detector ${id}: `, '')
              : 'The service could not be checked',
        };
      }
    };
  }

  return detector;
}
