/**
 * Recipe: AWS Comprehend `DetectPiiEntities` as a privacy detector (§128
 * t-1249).
 *
 * COPY THIS FILE to `lib/app/privacy/aws-comprehend.ts` and register it from
 * `lib/app/privacy-adapters.ts`; see `.context/privacy/recipes/aws-comprehend.md`.
 * Core never imports it: it is documentation an app copies, tested in
 * Sunrise against recorded-shape fixtures only, NOT against the live service.
 *
 * Comprehend requests are signed (AWS Signature Version 4), so this adapter
 * does not send HTTP itself: the app installs `@aws-sdk/client-comprehend`
 * and passes a `send` function that calls it. Nothing here imports the SDK,
 * which is why the file can live in Sunrise's docs with no dependency.
 *
 * The unit Comprehend's `BeginOffset` / `EndOffset` count in is NOT verified
 * (its docs say "character offset"). `offsets` is therefore required, with no
 * default; run the recipe's live offsets check once to settle it.
 */
import type { DetectedSpan, PrivacyDetector } from '@/lib/privacy/adapters/types';

/** Comprehend's PII entity types to Sunrise's. A type not here is dropped. */
export const COMPREHEND_TYPE_MAP: Readonly<Record<string, string>> = Object.freeze({
  NAME: 'PERSON',
  EMAIL: 'EMAIL',
  PHONE: 'PHONE',
  ADDRESS: 'ADDRESS',
  IP_ADDRESS: 'IP_ADDRESS',
  CREDIT_DEBIT_NUMBER: 'CARD_NUMBER',
  BANK_ACCOUNT_NUMBER: 'BANK_ACCOUNT',
  INTERNATIONAL_BANK_ACCOUNT_NUMBER: 'IBAN',
  UK_NATIONAL_INSURANCE_NUMBER: 'UK_NINO',
  UK_NATIONAL_HEALTH_SERVICE_NUMBER: 'NHS_NUMBER',
  UK_UNIQUE_TAXPAYER_REFERENCE_NUMBER: 'UK_UTR',
  PASSWORD: 'SECRET',
  AWS_ACCESS_KEY: 'SECRET',
  AWS_SECRET_KEY: 'SECRET',
  DATE_TIME: 'DATE',
});

/**
 * The longest piece of text sent in one request, in UTF-16 code units. At
 * most three UTF-8 bytes each, so a piece stays well under Comprehend's
 * 100 KB request limit (from memory, unverified). Longer text is sent in
 * overlapping pieces.
 */
export const COMPREHEND_MAX_PIECE = 20_000;

/** How much consecutive pieces share, so a value cut at one edge is whole in the next. */
export const COMPREHEND_PIECE_OVERLAP = 500;

/** What the SDK's `DetectPiiEntitiesCommand` takes. */
export interface ComprehendPiiInput {
  Text: string;
  LanguageCode: string;
}

/** What `send` resolves to: the SDK's `DetectPiiEntitiesCommandOutput`, structurally. */
export interface ComprehendPiiOutput {
  Entities?: readonly {
    Type?: string;
    BeginOffset?: number;
    EndOffset?: number;
    Score?: number;
  }[];
}

export interface ComprehendDetectorConfig {
  /** Your detector's id, e.g. `app.comprehend`. */
  id?: string;
  /** Where the region you call processes data: `eu-west-2` is `'UK'`. */
  jurisdiction: string;
  /** What Comprehend's offsets count. No default: see the recipe's live check. */
  offsets: 'utf16' | 'code_points';
  /** `en` or `es` (the languages Comprehend's PII detection takes, from memory). Default `en`. */
  languageCode?: string;
  /** Spans scoring below this are dropped. Default 0.5. */
  minScore?: number;
  /** Override the type map (each value must be a Sunrise entity type). */
  typeMap?: Readonly<Record<string, string>>;
  /**
   * Calls Comprehend: `(input, { abortSignal }) => client.send(new
   * DetectPiiEntitiesCommand(input), { abortSignal })`. It must pass the
   * signal on, or a timeout leaves the request running.
   */
  send: (
    input: ComprehendPiiInput,
    options: { abortSignal: AbortSignal }
  ) => Promise<ComprehendPiiOutput>;
}

/** A failed call. Never carries the text or the answer. */
export class ComprehendDetectorError extends Error {
  constructor(what: string) {
    super(`comprehend detector: ${what}`);
    this.name = 'ComprehendDetectorError';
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
      // Never between the two halves of an astral character.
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

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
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
 * Comprehend's answer for one piece to Sunrise spans over that piece:
 * renamed, filtered by score, offsets converted when they count code points.
 * Throws on offsets outside the piece.
 */
export function mapComprehendEntities(
  output: ComprehendPiiOutput,
  piece: string,
  offsets: 'utf16' | 'code_points',
  typeMap: Readonly<Record<string, string>> = COMPREHEND_TYPE_MAP,
  minScore = 0.5
): DetectedSpan[] {
  // Typed by the SDK, but still a remote answer: checked, not trusted.
  const entities: unknown = output.Entities ?? [];
  if (!Array.isArray(entities)) throw new ComprehendDetectorError('Entities is not a list');
  const list: unknown[] = entities;
  const table = offsets === 'code_points' ? codePointTable(piece) : null;
  const limit = table ? table.length - 1 : piece.length;
  const spans: DetectedSpan[] = [];
  for (const e of list) {
    if (!isRecord(e)) throw new ComprehendDetectorError('an entity is not an object');
    const { Type: kind, BeginOffset: start, EndOffset: end, Score: score } = e;
    if (
      typeof kind !== 'string' ||
      typeof start !== 'number' ||
      typeof end !== 'number' ||
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      typeof score !== 'number' ||
      !Number.isFinite(score)
    ) {
      throw new ComprehendDetectorError('an entity is not { Type, BeginOffset, EndOffset, Score }');
    }
    if (start < 0 || end <= start || end > limit) {
      throw new ComprehendDetectorError('an entity is outside the text');
    }
    const type = Object.hasOwn(typeMap, kind) ? typeMap[kind] : undefined;
    if (type === undefined || score < minScore) continue;
    spans.push({
      type,
      start: table ? table[start] : start,
      end: table ? table[end] : end,
      confidence: Math.min(1, Math.max(0, score)),
    });
  }
  return spans;
}

/**
 * A detector that asks AWS Comprehend. `external`: the text goes to AWS, so
 * at `TENANCY_MODE=multi` it runs only for orgs that approved it.
 */
export function createComprehendDetector(config: ComprehendDetectorConfig): PrivacyDetector {
  if (config.offsets !== 'utf16' && config.offsets !== 'code_points') {
    throw new Error('comprehend detector: offsets must be utf16 or code_points');
  }
  const typeMap = config.typeMap ?? COMPREHEND_TYPE_MAP;
  const languageCode = config.languageCode ?? 'en';
  const minScore = config.minScore ?? 0.5;
  return {
    id: config.id ?? 'app.comprehend',
    egress: 'external',
    jurisdiction: config.jurisdiction,
    entityTypes: [...new Set(Object.values(typeMap))],
    languages: [languageCode],
    async detect({ text }, ctx) {
      const spans: DetectedSpan[] = [];
      // One piece after another: each request honours the signal, and the
      // timeout bounds them all.
      for (const piece of textPieces(text, COMPREHEND_MAX_PIECE, COMPREHEND_PIECE_OVERLAP)) {
        ctx.signal.throwIfAborted();
        let output: ComprehendPiiOutput;
        try {
          output = await config.send(
            { Text: piece.text, LanguageCode: languageCode },
            { abortSignal: ctx.signal }
          );
        } catch (err) {
          ctx.signal.throwIfAborted();
          // The SDK's error names the failure; its message may quote the request.
          throw new ComprehendDetectorError(
            `the call failed (${err instanceof Error ? err.name : 'unknown error'})`
          );
        }
        for (const s of mapComprehendEntities(
          output,
          piece.text,
          config.offsets,
          typeMap,
          minScore
        )) {
          spans.push({ ...s, start: s.start + piece.offset, end: s.end + piece.offset });
        }
      }
      return spans;
    },
  };
}
