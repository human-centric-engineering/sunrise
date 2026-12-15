/**
 * Recipe: Azure AI Language PII entity recognition as a privacy detector
 * (§128 t-1249).
 *
 * COPY THIS FILE to `lib/app/privacy/azure-pii.ts` and register it from
 * `lib/app/privacy-adapters.ts`; see `.context/privacy/recipes/azure-pii.md`.
 * Core never imports it: it is documentation an app copies, tested in
 * Sunrise against recorded-shape fixtures only, NOT against the live service.
 *
 * Azure's answer is `results.documents[].entities[]` with `offset` and
 * `length`, not the HTTP detector's `{ spans: [...] }`, so this is a small
 * adapter. It asks for `stringIndexType: 'Utf16CodeUnit'`, so the offsets
 * already count what JavaScript counts and need no conversion; the default
 * (text elements, i.e. graphemes) would not.
 */
import type { DetectedSpan, PrivacyDetector } from '@/lib/privacy/adapters/types';
import { isRecord } from '@/lib/utils';

/** Azure's PII categories to Sunrise's. A category not here is dropped. */
export const AZURE_PII_TYPE_MAP: Readonly<Record<string, string>> = Object.freeze({
  Person: 'PERSON',
  Organization: 'ORG',
  Email: 'EMAIL',
  PhoneNumber: 'PHONE',
  Address: 'ADDRESS',
  IPAddress: 'IP_ADDRESS',
  CreditCardNumber: 'CARD_NUMBER',
  InternationalBankingAccountNumber: 'IBAN',
  UKNationalInsuranceNumber: 'UK_NINO',
  UKNationalHealthNumber: 'NHS_NUMBER',
  UKDriversLicenseNumber: 'UK_DRIVING_LICENCE',
  DateTime: 'DATE',
});

/** The API version asked for. Check it against your resource. */
export const AZURE_PII_API_VERSION = '2023-04-01';

/**
 * The longest document sent, in UTF-16 code units: under Azure's synchronous
 * limit of 5,120 characters per document (from memory, unverified). Longer
 * text is sent as overlapping documents.
 */
export const AZURE_PII_MAX_DOCUMENT = 5_000;

/** How much consecutive documents share, so a value cut at one edge is whole in the next. */
export const AZURE_PII_DOCUMENT_OVERLAP = 200;

/** Documents per request (Azure's limit for PII, from memory, unverified). */
export const AZURE_PII_DOCUMENTS_PER_REQUEST = 5;

/** The most bytes of answer read; a longer one fails the call. */
export const AZURE_PII_MAX_RESPONSE_BYTES = 1_048_576;

export interface AzurePiiDetectorConfig {
  /** Your detector's id, e.g. `app.azure-pii`. */
  id?: string;
  /** Your Language resource's endpoint, e.g. `https://my-language.cognitiveservices.azure.com`. */
  endpoint: string;
  /** The NAME of the environment variable holding the resource key (never the key). */
  keyEnv: string;
  /** Where the resource's region processes data: `uksouth` is `'UK'`. */
  jurisdiction: string;
  /** Sent as each document's `language`. Default `en`. */
  language?: string;
  /** Spans scoring below this are dropped. Default 0.5. */
  minScore?: number;
  /** Override the type map (each value must be a Sunrise entity type). */
  typeMap?: Readonly<Record<string, string>>;
  /** For tests only: the fetch to use. Default the global fetch. */
  fetch?: typeof fetch;
}

/** A failed call. Never carries the text, the key or the answer. */
export class AzurePiiDetectorError extends Error {
  constructor(what: string) {
    super(`azure pii detector: ${what}`);
    this.name = 'AzurePiiDetectorError';
  }
}

/**
 * Split `text` into pieces of at most `max` code units, each starting
 * `overlap` units before the last one ended, cut at whitespace where one is
 * near and never inside a surrogate pair.
 */
export function textPieces(
  text: string,
  max: number,
  overlap: number
): { offset: number; text: string }[] {
  if (text.length <= max) return [{ offset: 0, text }];
  const pieces: { offset: number; text: string }[] = [];
  let start = 0;
  for (;;) {
    let end = Math.min(start + max, text.length);
    if (end < text.length) {
      const space = text.lastIndexOf(' ', end);
      if (space > start + max - overlap) end = space;
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end--;
    }
    pieces.push({ offset: start, text: text.slice(start, end) });
    if (end >= text.length) return pieces;
    let next = end - overlap;
    const code = text.charCodeAt(next);
    if (code >= 0xdc00 && code <= 0xdfff) next--;
    start = Math.max(next, start + 1);
  }
}

/**
 * Azure's answer to Sunrise spans, per document id: renamed, filtered by
 * score. Offsets are UTF-16 because the request asked for `Utf16CodeUnit`.
 * Throws on an answer that is not Azure's shape, on a document error, and on
 * offsets outside the document.
 */
export function mapAzurePiiResults(
  answer: unknown,
  documents: ReadonlyMap<string, string>,
  typeMap: Readonly<Record<string, string>> = AZURE_PII_TYPE_MAP,
  minScore = 0.5
): Map<string, DetectedSpan[]> {
  const results = isRecord(answer) ? answer.results : undefined;
  if (!isRecord(results) || !Array.isArray(results.documents)) {
    throw new AzurePiiDetectorError('the answer is not { results: { documents } }');
  }
  // A document that failed contributes nothing: treat it as a failed call,
  // never as "nothing found".
  if (Array.isArray(results.errors) && results.errors.length > 0) {
    throw new AzurePiiDetectorError('the service reported a document error');
  }
  const out = new Map<string, DetectedSpan[]>();
  const docs: unknown[] = results.documents;
  for (const doc of docs) {
    if (!isRecord(doc) || typeof doc.id !== 'string' || !Array.isArray(doc.entities)) {
      throw new AzurePiiDetectorError('a document is not { id, entities }');
    }
    const text = documents.get(doc.id);
    if (text === undefined) throw new AzurePiiDetectorError('a document id was not sent');
    const spans: DetectedSpan[] = [];
    const entities: unknown[] = doc.entities;
    for (const e of entities) {
      if (!isRecord(e)) throw new AzurePiiDetectorError('an entity is not an object');
      const { category, offset, length, confidenceScore: score } = e;
      if (
        typeof category !== 'string' ||
        typeof offset !== 'number' ||
        typeof length !== 'number' ||
        !Number.isInteger(offset) ||
        !Number.isInteger(length) ||
        typeof score !== 'number' ||
        !Number.isFinite(score)
      ) {
        throw new AzurePiiDetectorError(
          'an entity is not { category, offset, length, confidenceScore }'
        );
      }
      if (offset < 0 || length <= 0 || offset + length > text.length) {
        throw new AzurePiiDetectorError('an entity is outside the text');
      }
      const type = Object.hasOwn(typeMap, category) ? typeMap[category] : undefined;
      if (type === undefined || score < minScore) continue;
      spans.push({
        type,
        start: offset,
        end: offset + length,
        confidence: Math.min(1, Math.max(0, score)),
      });
    }
    out.set(doc.id, spans);
  }
  for (const id of documents.keys()) {
    if (!out.has(id)) throw new AzurePiiDetectorError('a document sent has no result');
  }
  return out;
}

async function readCapped(res: Response): Promise<string> {
  if (Number(res.headers.get('content-length')) > AZURE_PII_MAX_RESPONSE_BYTES) {
    await res.body?.cancel();
    throw new AzurePiiDetectorError('the answer is too large');
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > AZURE_PII_MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new AzurePiiDetectorError('the answer is too large');
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * A detector that asks Azure AI Language. `external`: the text goes to
 * Microsoft, so at `TENANCY_MODE=multi` it runs only for orgs that approved it.
 */
export function createAzurePiiDetector(config: AzurePiiDetectorConfig): PrivacyDetector {
  const endpoint = new URL(config.endpoint);
  if (endpoint.protocol !== 'https:') {
    throw new Error('azure pii detector: the endpoint must be https');
  }
  if (endpoint.username !== '' || endpoint.password !== '') {
    throw new Error('azure pii detector: the endpoint must not carry credentials; use keyEnv');
  }
  const url = new URL('/language/:analyze-text', endpoint);
  url.searchParams.set('api-version', AZURE_PII_API_VERSION);
  const typeMap = config.typeMap ?? AZURE_PII_TYPE_MAP;
  const language = config.language ?? 'en';
  const minScore = config.minScore ?? 0.5;
  const doFetch = config.fetch ?? ((input, init) => fetch(input, init));

  async function ask(
    pieces: readonly { id: string; offset: number; text: string }[],
    signal: AbortSignal
  ): Promise<DetectedSpan[]> {
    const key = process.env[config.keyEnv];
    if (!key)
      throw new AzurePiiDetectorError(`the environment variable ${config.keyEnv} is not set`);
    let res: Response;
    try {
      res = await doFetch(url, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'Ocp-Apim-Subscription-Key': key,
        },
        body: JSON.stringify({
          kind: 'PiiEntityRecognition',
          parameters: { modelVersion: 'latest', stringIndexType: 'Utf16CodeUnit' },
          analysisInput: {
            documents: pieces.map((p) => ({ id: p.id, language, text: p.text })),
          },
        }),
      });
    } catch {
      signal.throwIfAborted();
      throw new AzurePiiDetectorError('could not reach the service, or it redirected');
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new AzurePiiDetectorError(`the service answered HTTP ${res.status}`);
    }
    let answer: unknown;
    try {
      answer = JSON.parse(await readCapped(res));
    } catch (err) {
      if (err instanceof AzurePiiDetectorError) throw err;
      // Aborted while reading the answer: the timeout, not a bad answer.
      signal.throwIfAborted();
      throw new AzurePiiDetectorError('the answer is not JSON');
    }
    const byId = mapAzurePiiResults(
      answer,
      new Map(pieces.map((p) => [p.id, p.text])),
      typeMap,
      minScore
    );
    return pieces.flatMap((p) =>
      (byId.get(p.id) ?? []).map((s) => ({
        ...s,
        start: s.start + p.offset,
        end: s.end + p.offset,
      }))
    );
  }

  return {
    id: config.id ?? 'app.azure-pii',
    egress: 'external',
    jurisdiction: config.jurisdiction,
    entityTypes: [...new Set(Object.values(typeMap))],
    languages: [language],
    async detect({ text }, ctx) {
      const pieces = textPieces(text, AZURE_PII_MAX_DOCUMENT, AZURE_PII_DOCUMENT_OVERLAP).map(
        (p, i) => ({ ...p, id: String(i + 1) })
      );
      const spans: DetectedSpan[] = [];
      for (let i = 0; i < pieces.length; i += AZURE_PII_DOCUMENTS_PER_REQUEST) {
        ctx.signal.throwIfAborted();
        spans.push(
          ...(await ask(pieces.slice(i, i + AZURE_PII_DOCUMENTS_PER_REQUEST), ctx.signal))
        );
      }
      return spans;
    },
  };
}
