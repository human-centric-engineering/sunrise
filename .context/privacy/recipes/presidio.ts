/**
 * Recipe: Microsoft Presidio Analyzer as a privacy detector (§128 t-1249).
 *
 * COPY THIS FILE to `lib/app/privacy/presidio.ts` and register it from
 * `lib/app/privacy-adapters.ts`; see `.context/privacy/recipes/presidio.md`.
 * Core never imports it: it is documentation an app copies, tested in
 * Sunrise against recorded-shape fixtures only, NOT against a live Presidio.
 *
 * Presidio's `/analyze` answers a bare list of `{ entity_type, start, end,
 * score }`, not the HTTP detector's `{ spans: [...] }`, so this is a small
 * adapter rather than a `createHttpPrivacyDetector()` config. Presidio is
 * Python, so its offsets count code points; they are converted here.
 */
import type { DetectedSpan, PrivacyDetector } from '@/lib/privacy/adapters/types';
import { isRecord } from '@/lib/utils';

/** Presidio's entity names to Sunrise's. A name not here is dropped. */
export const PRESIDIO_TYPE_MAP: Readonly<Record<string, string>> = Object.freeze({
  PERSON: 'PERSON',
  EMAIL_ADDRESS: 'EMAIL',
  PHONE_NUMBER: 'PHONE',
  LOCATION: 'LOCATION',
  IP_ADDRESS: 'IP_ADDRESS',
  CREDIT_CARD: 'CARD_NUMBER',
  IBAN_CODE: 'IBAN',
  UK_NHS: 'NHS_NUMBER',
  UK_NINO: 'UK_NINO',
  DATE_TIME: 'DATE',
});

/** The most bytes of answer read; a longer one fails the call. */
export const PRESIDIO_MAX_RESPONSE_BYTES = 1_048_576;

export interface PresidioDetectorConfig {
  /** Your detector's id, e.g. `app.presidio`. */
  id?: string;
  /** The analyzer's base address, e.g. `http://presidio-analyzer:3000`. */
  baseUrl: string;
  /**
   * `self_hosted` (the default) when you run the analyzer. `external` when
   * another company runs it for you: then `jurisdiction` is required, the
   * address must be https, and at `TENANCY_MODE=multi` each org must approve
   * it. The runner trusts this declaration, so say `external` for anything
   * you do not operate.
   */
  egress?: 'self_hosted' | 'external';
  /** Where an `external` analyzer processes data, e.g. `'UK'`. */
  jurisdiction?: string;
  /** Sent as `language`. Presidio needs one. Default `en`. */
  language?: string;
  /**
   * Spans scoring below this are dropped. Default 0.3: Presidio scores a bare
   * phone-number match at about 0.4 and raises it only with a context word
   * nearby (from memory, unverified), so a higher floor would drop phones.
   */
  minScore?: number;
  /** Override the type map (each value must be a Sunrise entity type). */
  typeMap?: Readonly<Record<string, string>>;
  /** For tests only: the fetch to use. Default the global fetch. */
  fetch?: typeof fetch;
}

/** A failed call. Never carries the text, the answer or the address. */
export class PresidioDetectorError extends Error {
  constructor(what: string) {
    super(`presidio detector: ${what}`);
    this.name = 'PresidioDetectorError';
  }
}

/** Code-point index → UTF-16 index, with one entry past the end. */
function codePointTable(text: string): number[] {
  const table: number[] = [];
  let utf16 = 0;
  for (const char of text) {
    table.push(utf16);
    utf16 += char.length;
  }
  table.push(utf16);
  return table;
}

/**
 * Presidio's answer to Sunrise spans: renamed, filtered by score, offsets
 * converted from code points. Throws on an answer that is not Presidio's
 * shape or whose offsets fall outside the text.
 */
export function mapPresidioResults(
  answer: unknown,
  text: string,
  typeMap: Readonly<Record<string, string>> = PRESIDIO_TYPE_MAP,
  minScore = 0.3
): DetectedSpan[] {
  if (!Array.isArray(answer)) throw new PresidioDetectorError('the answer is not a list');
  const table = codePointTable(text);
  const spans: DetectedSpan[] = [];
  const results: unknown[] = answer;
  for (const raw of results) {
    if (!isRecord(raw)) throw new PresidioDetectorError('a result is not an object');
    const { entity_type: kind, start, end, score } = raw;
    if (
      typeof kind !== 'string' ||
      typeof start !== 'number' ||
      typeof end !== 'number' ||
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      typeof score !== 'number' ||
      !Number.isFinite(score)
    ) {
      throw new PresidioDetectorError('a result is not { entity_type, start, end, score }');
    }
    if (start < 0 || end <= start || end >= table.length) {
      throw new PresidioDetectorError('a result is outside the text');
    }
    const type = Object.hasOwn(typeMap, kind) ? typeMap[kind] : undefined;
    if (type === undefined || score < minScore) continue;
    spans.push({
      type,
      start: table[start],
      end: table[end],
      confidence: Math.min(1, Math.max(0, score)),
    });
  }
  return spans;
}

async function readCapped(res: Response): Promise<string> {
  if (Number(res.headers.get('content-length')) > PRESIDIO_MAX_RESPONSE_BYTES) {
    await res.body?.cancel();
    throw new PresidioDetectorError('the answer is too large');
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > PRESIDIO_MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new PresidioDetectorError('the answer is too large');
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * A detector that asks a Presidio Analyzer you run. `self_hosted`: the text
 * goes to your own container, so no org approval is needed.
 */
export function createPresidioDetector(config: PresidioDetectorConfig): PrivacyDetector {
  const base = new URL(config.baseUrl);
  if (base.protocol !== 'http:' && base.protocol !== 'https:') {
    throw new Error('presidio detector: baseUrl must be http or https');
  }
  if (base.username !== '' || base.password !== '') {
    throw new Error('presidio detector: baseUrl must not carry credentials');
  }
  const egress = config.egress ?? 'self_hosted';
  if (egress === 'external' && (base.protocol !== 'https:' || !config.jurisdiction)) {
    throw new Error(
      'presidio detector: an external analyzer needs an https baseUrl and a jurisdiction'
    );
  }
  const analyze = new URL('analyze', base.href.endsWith('/') ? base.href : `${base.href}/`);
  const health = new URL('health', analyze);
  const typeMap = config.typeMap ?? PRESIDIO_TYPE_MAP;
  const language = config.language ?? 'en';
  const minScore = config.minScore ?? 0.3;
  const doFetch = config.fetch ?? ((input, init) => fetch(input, init));

  async function send(url: URL, init: RequestInit): Promise<Response> {
    try {
      // A redirect would send the text somewhere nothing checked.
      return await doFetch(url, { ...init, redirect: 'error' });
    } catch {
      // A timeout or an abandoned call is that, not an unreachable analyzer.
      init.signal?.throwIfAborted();
      // Not the cause: it may quote the address.
      throw new PresidioDetectorError('could not reach the analyzer, or it redirected');
    }
  }

  return {
    id: config.id ?? 'app.presidio',
    egress,
    ...(egress === 'external' ? { jurisdiction: config.jurisdiction } : {}),
    entityTypes: [...new Set(Object.values(typeMap))],
    languages: [language],
    async detect({ text }, ctx) {
      const res = await send(analyze, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ text, language }),
        signal: ctx.signal,
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new PresidioDetectorError(`the analyzer answered HTTP ${res.status}`);
      }
      let answer: unknown;
      try {
        answer = JSON.parse(await readCapped(res));
      } catch (err) {
        if (err instanceof PresidioDetectorError) throw err;
        // Aborted while reading the answer: the timeout, not a bad answer.
        ctx.signal.throwIfAborted();
        throw new PresidioDetectorError('the answer is not JSON');
      }
      return mapPresidioResults(answer, text, typeMap, minScore);
    },
    async health() {
      try {
        const res = await send(health, { method: 'GET', signal: AbortSignal.timeout(5000) });
        await res.body?.cancel();
        return res.ok
          ? { ok: true }
          : { ok: false, detail: `The analyzer answered HTTP ${res.status}` };
      } catch {
        return { ok: false, detail: 'The analyzer could not be reached' };
      }
    },
  };
}
