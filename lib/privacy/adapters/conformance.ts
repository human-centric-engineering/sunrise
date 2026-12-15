/**
 * The privacy detector conformance kit (§128 t-1249).
 *
 * An app that connects its own privacy service runs this from its own vitest
 * file, against its own detector, before real text goes through it:
 *
 * ```typescript
 * // tests/unit/lib/app/privacy/presidio.test.ts
 * import {
 *   assertPrivacyDetectorConforms,
 *   checkPrivacyDetector,
 * } from '@/lib/privacy/adapters/conformance';
 *
 * it('conforms', async () => {
 *   const report = await checkPrivacyDetector(myDetector, {
 *     timeoutMs: 1500,
 *     stalled: myDetectorAgainstAServiceThatNeverAnswers,
 *   });
 *   assertPrivacyDetectorConforms(report);
 *   expect(report.corpus?.heldOut.types.EMAIL.recall).toBeGreaterThan(0.9);
 * });
 * ```
 *
 * **What it checks**, each a named entry in the report:
 *
 * - `offsets` — a probe value is found at the same place relative to itself
 *   with and without astral characters (emoji) before it. A detector that
 *   counts code points where JavaScript counts UTF-16 code units passes on
 *   plain text and masks the wrong characters after any emoji, sending the
 *   real value: the commonest silent fault. A detector that finds none of the
 *   probes fails, since nothing was shown.
 * - `timeout` — called with a signal that aborts at the registration's
 *   timeout, it settles by then (plus a grace), and never hands back a result
 *   after the abort.
 * - `abort` — called with a signal aborted while it works, it rejects within
 *   the grace instead of finishing.
 * - `well_formed` — every answer it gave is one the runner accepts
 *   (`validateSpans`): integer offsets inside the text, a valid type name, a
 *   confidence in [0, 1]. The runner discards a malformed answer whole.
 * - `declared_types` — every span's type is one the detector declared. The
 *   runner discards the whole answer otherwise.
 *
 * The timeout and abort checks can only see the signal honoured when the
 * detector is still working when it aborts. A detector that finished first
 * reads `not_shown`, which does not fail. Pass `stalled` (the same adapter,
 * pointed at a service that takes the request and never answers) and both
 * checks run against it, where finishing first is impossible and `not_shown`
 * becomes `failed`.
 *
 * **What it scores.** Unless `corpus: false`, the detector alone runs over
 * Sunrise's labelled PII corpus (the development and held-out sets) and the
 * report gives recall and precision per entity type beside what core's own
 * detectors record in `baseline.json`. The score is a report, not a bar: an
 * app's service is often meant to find what core does not, and only the app
 * knows which figures it needs. Assert on the ones you rely on.
 *
 * **Test code, not production code.** It imports the corpus fixtures, so it
 * must never be imported from anything a route, the proxy or the
 * instrumentation hook reaches: `tests/unit/lib/privacy/adapters/
 * conformance-imports.test.ts` fails if any non-test file does. It lives
 * under `lib/` only so an app's tests can import it by the same `@/` path.
 *
 * @see .context/privacy/llm-privacy-layer.md — *Conformance kit and recipes*
 */
import {
  DEFAULT_DETECTOR_TIMEOUT_MS,
  MAX_DETECTOR_TIMEOUT_MS,
} from '@/lib/privacy/adapters/registry';
import { MalformedSpansError, validateSpans } from '@/lib/privacy/adapters/spans';
import type {
  AttributedSpan,
  DetectContext,
  DetectedSpan,
  KnownValue,
  PrivacyDetector,
} from '@/lib/privacy/adapters/types';
import { DEVELOPMENT_CORPUS, HELD_OUT_CORPUS } from '@/tests/fixtures/privacy/pii-corpus';
import baseline from '@/tests/fixtures/privacy/pii-corpus/baseline.json';
import { scoreCorpus, type TypedRange } from '@/tests/fixtures/privacy/pii-corpus/score';
import type { CorpusCase } from '@/tests/fixtures/privacy/pii-corpus/types';

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

/** The checks, in the order they appear in a report. */
export const CONFORMANCE_CHECKS = [
  'offsets',
  'timeout',
  'abort',
  'well_formed',
  'declared_types',
] as const;

export type ConformanceCheckName = (typeof CONFORMANCE_CHECKS)[number];

/**
 * - `passed` — shown to hold.
 * - `failed` — shown not to; {@link assertPrivacyDetectorConforms} throws.
 * - `not_shown` — the kit could not observe it (a timeout or abort check on a
 *   detector that finished first, with no `stalled` detector). Does not fail.
 */
export type ConformanceStatus = 'passed' | 'failed' | 'not_shown';

export interface ConformanceCheck {
  name: ConformanceCheckName;
  status: ConformanceStatus;
  /** What was seen. Names probes and corpus case ids, never detected text. */
  detail: string;
}

/**
 * Text holding one value the detector should find. `value` must occur
 * exactly once in `text`.
 */
export interface ConformanceProbe {
  type: string;
  text: string;
  value: string;
  /** Passed as `ctx.knownValues`, except to an `external` detector (the runner sends it none). */
  knownValues?: readonly KnownValue[];
}

export interface ConformanceOptions {
  /** The `timeoutMs` the detector is registered with. Default: the registry's default (1000). */
  timeoutMs?: number;
  /** How long past an abort a detector may take to settle. Default 250. */
  graceMs?: number;
  /**
   * The same adapter, configured against a service that accepts the request
   * and never answers. The timeout and abort checks then run against it, so
   * they show the signal reaching the I/O instead of reading `not_shown`.
   */
  stalled?: PrivacyDetector;
  /** Replaces {@link CONFORMANCE_PROBES}: for a detector that finds none of them. */
  probes?: readonly ConformanceProbe[];
  /** Score on the PII corpus. Default true. */
  corpus?: boolean;
}

/** One entity type's figures on one corpus set. */
export interface CorpusTypeReport {
  /** Values labelled with this type. */
  labelled: number;
  /** Spans the detector reported with this type. */
  detected: number;
  /** Labelled values fully covered by any span, over `labelled`; 4 decimals; null when none labelled. */
  recall: number | null;
  /** Spans of this type over something labelled, over `detected`; 4 decimals; null when none detected. */
  precision: number | null;
  /** Whether the detector declared this type. A type it did not declare can still be recalled by a span of another. */
  declared: boolean;
  /** What core's own detectors record for this type, together, in `baseline.json`; null when it records none. */
  baseline: { recall: number | null; precision: number | null } | null;
}

export interface CorpusSetReport {
  cases: number;
  /** Ids of the cases whose call failed (threw, timed out or answered malformed); they count as finding nothing. */
  failedCases: string[];
  types: Record<string, CorpusTypeReport>;
}

export interface PrivacyCorpusReport {
  /** The cases written alongside core's detectors. */
  development: CorpusSetReport;
  /** The cases written without sight of them: the closer estimate on unseen text. */
  heldOut: CorpusSetReport;
}

export interface PrivacyConformanceReport {
  detectorId: string;
  /** True when no check `failed`. */
  passed: boolean;
  checks: ConformanceCheck[];
  /** Null when run with `corpus: false`. */
  corpus: PrivacyCorpusReport | null;
}

// ---------------------------------------------------------------------------
// Probes
// ---------------------------------------------------------------------------

/**
 * Put before each probe's text for the offsets check: a plain emoji, an
 * emoji with a skin-tone modifier and a ZWJ sequence. Five astral code
 * points (the joiner is not one), so a detector counting code points is out
 * by five UTF-16 units.
 */
export const ASTRAL_PREFIX = '😀 Thanks 👍🏽 from the 👩‍💻 team. ';

/**
 * Invented values only: a reserved example domain, an Ofcom drama-range
 * number, a postcode and a name that core's own detectors find. A probe is
 * run when its type is one the detector declares.
 */
export const CONFORMANCE_PROBES: readonly ConformanceProbe[] = Object.freeze(
  [
    {
      type: 'EMAIL',
      text: 'Please write to jo.bloggs@example.com about the refund.',
      value: 'jo.bloggs@example.com',
    },
    {
      type: 'PHONE',
      text: 'You can ring me on 07700 900123 after six tonight.',
      value: '07700 900123',
    },
    {
      type: 'PERSON',
      text: 'I spoke to Sarah Thompson about the refund yesterday.',
      value: 'Sarah Thompson',
    },
    {
      type: 'POSTCODE',
      text: 'The parcel should go to the depot at LS1 4AP please.',
      value: 'LS1 4AP',
    },
  ].map((probe) => Object.freeze(probe))
);

// ---------------------------------------------------------------------------
// Running the detector
// ---------------------------------------------------------------------------

const DEFAULT_GRACE_MS = 250;

/**
 * How long one offsets probe or corpus case may take: generous, since neither
 * is a timing test (a live service's first call may be slow), and well under
 * vitest's default 30 s test timeout, so a service that never answers is a
 * failed check, not a killed test. The registration's timeout is for the
 * timeout and abort checks.
 */
const CALL_DEADLINE_MS = 10_000;

type Settled =
  | { kind: 'resolved'; value: unknown; afterAbort: boolean }
  | { kind: 'rejected'; error: unknown; afterAbort: boolean }
  | { kind: 'pending' };

function context(
  detector: PrivacyDetector,
  signal: AbortSignal,
  knownValues: readonly KnownValue[] | undefined
): DetectContext {
  return {
    signal,
    scopeId: `conformance:${detector.id}`,
    // As the runner does: another processor is sent the text and nothing else.
    knownValues: detector.egress === 'external' ? [] : (knownValues ?? []),
    priorSpans: [],
  };
}

/**
 * Yield to the microtask queue only, 50 turns, so no I/O can complete
 * meanwhile. A detector still running after that (I/O, a timer, or more than
 * 50 awaits of in-process work) is aborted mid-work, and must then reject.
 */
async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

/** Wait for `work` or `ms`, whichever comes first, and leave no timer behind. */
async function raceDelay(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([work, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Call `detect`, abort its signal (`abortAt`: `'now'` once it has had its
 * microtasks, or after N ms), and wait up to `graceMs` after the abort for it
 * to settle. Says whether it settled before or after the abort.
 */
async function callAndAbort(
  detector: PrivacyDetector,
  text: string,
  knownValues: readonly KnownValue[] | undefined,
  abortAt: 'now' | number,
  graceMs: number
): Promise<Settled> {
  const controller = new AbortController();
  let aborted = false;
  let settled: Settled = { kind: 'pending' };
  // `.then` so a synchronous throw becomes a rejection too.
  const work: Promise<unknown> = Promise.resolve().then(() =>
    detector.detect({ text }, context(detector, controller.signal, knownValues))
  );
  const done = work.then(
    (value) => {
      settled = { kind: 'resolved', value, afterAbort: aborted };
    },
    (error: unknown) => {
      settled = { kind: 'rejected', error, afterAbort: aborted };
    }
  );
  if (abortAt === 'now') {
    await drainMicrotasks();
  } else {
    await raceDelay(done, abortAt);
  }
  if (settled.kind === 'pending') {
    aborted = true;
    controller.abort(
      abortAt === 'now'
        ? new DOMException('aborted by the conformance kit', 'AbortError')
        : new DOMException('timed out (conformance kit)', 'TimeoutError')
    );
    await raceDelay(done, graceMs);
  }
  // Whatever it does later must not become an unhandled rejection.
  work.catch(() => undefined);
  return settled;
}

/** One call with a generous deadline, for the offsets probes and the corpus. */
async function callOnce(
  detector: PrivacyDetector,
  text: string,
  knownValues: readonly KnownValue[] | undefined,
  timeoutMs: number
): Promise<{ ok: true; value: unknown } | { ok: false; error: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException('timed out', 'TimeoutError')),
    timeoutMs
  );
  try {
    const value: unknown = await Promise.race([
      Promise.resolve().then(() =>
        detector.detect({ text }, context(detector, controller.signal, knownValues))
      ),
      new Promise((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(abortReason(controller.signal)), {
          once: true,
        });
      }),
    ]);
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error };
  } finally {
    clearTimeout(timer);
  }
}

/** The abort reason as an Error; a caller may abort with anything. */
function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('aborted');
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

// ---------------------------------------------------------------------------
// The output checks
// ---------------------------------------------------------------------------

/** Collects the well_formed and declared_types findings across every answer the kit saw. */
class OutputLedger {
  readonly malformed: string[] = [];
  readonly undeclared: string[] = [];
  answers = 0;

  constructor(private readonly detector: PrivacyDetector) {}

  /**
   * Check one answer. Returns the spans the runner would use, or null when
   * it would discard the answer.
   */
  accept(result: unknown, text: string, where: string): AttributedSpan[] | null {
    this.answers++;
    // Structure first, against the types the answer itself names, so an
    // undeclared type is told apart from a broken span.
    const named = new Set<string>();
    if (Array.isArray(result)) {
      const items: unknown[] = result;
      for (const s of items) {
        if (s !== null && typeof s === 'object' && 'type' in s && typeof s.type === 'string') {
          named.add(s.type);
        }
      }
    }
    let spans: AttributedSpan[];
    try {
      spans = validateSpans(result, text, this.detector.id, named);
    } catch (err) {
      const reason = err instanceof MalformedSpansError ? err.reason : errorName(err);
      this.malformed.push(`${where}: ${reason}`);
      return null;
    }
    const declared = new Set(this.detector.entityTypes);
    const extra = [...new Set(spans.map((s) => s.type).filter((t) => !declared.has(t)))];
    if (extra.length > 0) {
      this.undeclared.push(`${where}: ${extra.join(', ')}`);
      return null;
    }
    return spans;
  }

  checks(): ConformanceCheck[] {
    const list = (items: string[]) =>
      items.slice(0, 5).join('; ') + (items.length > 5 ? `; and ${items.length - 5} more` : '');
    return [
      this.malformed.length === 0
        ? {
            name: 'well_formed',
            status: 'passed',
            detail: `${this.answers} answers, all accepted by the runner`,
          }
        : {
            name: 'well_formed',
            status: 'failed',
            detail: `the runner would discard these answers whole: ${list(this.malformed)}`,
          },
      this.undeclared.length === 0
        ? {
            name: 'declared_types',
            status: 'passed',
            detail: `every span's type is declared (${this.detector.entityTypes.join(', ')})`,
          }
        : {
            name: 'declared_types',
            status: 'failed',
            detail: `spans of types the detector did not declare; the runner would discard these answers whole: ${list(this.undeclared)}`,
          },
    ];
  }
}

// ---------------------------------------------------------------------------
// Offsets
// ---------------------------------------------------------------------------

/**
 * Why the spans differ. Any difference fails, since either way the value is
 * not masked as it was without the emoji; this only says what it looks like.
 */
function offsetDiagnosis(plain: readonly string[], astral: readonly string[]): string {
  const parse = (r: string) => r.split('..').map(Number);
  if (astral.length === 0) {
    return 'The detector missed the value after emoji, or its offsets moved off it entirely.';
  }
  const shifts = new Set<number>();
  if (plain.length === astral.length) {
    plain.forEach((r, i) => {
      const [ps, pe] = parse(r);
      const [as, ae] = parse(astral[i]);
      shifts.add(ps - pe === as - ae ? ps - as : Number.NaN);
    });
  }
  const [shift] = [...shifts];
  return shifts.size === 1 && shift > 0
    ? `The same spans, ${shift} units early: the detector most likely passes code-point offsets through; convert them to UTF-16 code units.`
    : 'The detector found the value differently after emoji; check how it counts offsets and that it still finds the value.';
}

/** The spans overlapping [from, to), as offsets relative to `from`. */
function relativeTo(spans: readonly DetectedSpan[], from: number, to: number): string[] {
  return spans
    .filter((s) => s.start < to && from < s.end)
    .map((s) => `${s.start - from}..${s.end - from}`)
    .sort();
}

async function offsetsCheck(
  detector: PrivacyDetector,
  probes: readonly ConformanceProbe[],
  ledger: OutputLedger
): Promise<ConformanceCheck> {
  const declared = new Set(detector.entityTypes);
  const relevant = probes.filter((p) => declared.has(p.type));
  const shown: string[] = [];
  const notFound: string[] = [];
  for (const probe of relevant) {
    const at = probe.text.indexOf(probe.value);
    const variants = [
      { text: probe.text, at, label: `${probe.type} probe` },
      {
        text: ASTRAL_PREFIX + probe.text,
        at: ASTRAL_PREFIX.length + at,
        label: `${probe.type} probe after emoji`,
      },
    ];
    const seen: string[][] = [];
    for (const v of variants) {
      const answer = await callOnce(detector, v.text, probe.knownValues, CALL_DEADLINE_MS);
      if (!answer.ok) {
        return {
          name: 'offsets',
          status: 'failed',
          detail: `the ${v.label} call failed (${errorName(answer.error)})`,
        };
      }
      const spans = ledger.accept(answer.value, v.text, v.label);
      if (spans === null) {
        return {
          name: 'offsets',
          status: 'failed',
          detail: `the ${v.label} answer would be discarded (see well_formed / declared_types)`,
        };
      }
      seen.push(relativeTo(spans, v.at, v.at + probe.value.length));
    }
    const [plain, astral] = seen;
    if (plain.length === 0) {
      notFound.push(probe.type);
      continue;
    }
    if (plain.join() !== astral.join()) {
      return {
        name: 'offsets',
        status: 'failed',
        detail:
          `the ${probe.type} probe's spans changed when emoji came before it ` +
          `(relative to the value: [${plain.join(', ')}] without, [${astral.join(', ') || 'none'}] with). ` +
          offsetDiagnosis(plain, astral),
      };
    }
    shown.push(probe.type);
  }
  if (shown.length === 0) {
    return {
      name: 'offsets',
      status: 'failed',
      detail:
        relevant.length === 0
          ? `no probe has a type the detector declares (${detector.entityTypes.join(', ')}); pass \`probes\``
          : `the detector found none of the probe values (${notFound.join(', ')}); pass \`probes\` it finds`,
    };
  }
  return {
    name: 'offsets',
    status: 'passed',
    detail:
      `the same offsets with and without emoji before the value: ${shown.join(', ')}` +
      (notFound.length > 0 ? ` (not found, so not checked: ${notFound.join(', ')})` : ''),
  };
}

// ---------------------------------------------------------------------------
// Timeout and abort
// ---------------------------------------------------------------------------

function signalCheck(
  name: 'timeout' | 'abort',
  settled: Settled,
  stalled: boolean,
  limit: string
): ConformanceCheck {
  if (settled.kind === 'pending') {
    return {
      name,
      status: 'failed',
      detail: `still running ${limit} after its signal aborted: it does not honour the signal`,
    };
  }
  if (!settled.afterAbort && settled.kind === 'rejected') {
    return {
      name,
      status: stalled ? 'failed' : 'not_shown',
      detail: `it failed (${errorName(settled.error)}) before its signal aborted, so honouring the signal was not observed`,
    };
  }
  if (!settled.afterAbort) {
    return stalled
      ? {
          name,
          status: 'failed',
          detail:
            'the `stalled` detector settled before its signal aborted, so it is not stalled: point it at a service that never answers',
        }
      : {
          name,
          status: 'not_shown',
          detail:
            'it finished before its signal aborted, so honouring the signal was not observed; pass `stalled` to show it',
        };
  }
  if (settled.kind === 'resolved') {
    return {
      name,
      status: 'failed',
      detail:
        'it returned a result after its signal aborted: it ignores the signal and keeps working',
    };
  }
  return {
    name,
    status: 'passed',
    detail: `rejected (${errorName(settled.error)}) within ${limit} of its signal aborting`,
  };
}

// ---------------------------------------------------------------------------
// The corpus
// ---------------------------------------------------------------------------

interface RecordedSet {
  types: Record<string, { recall: number | null; precision: number | null }>;
}

const round = (n: number | null) => (n === null ? null : Math.round(n * 10000) / 10000);

async function scoreSet(
  detector: PrivacyDetector,
  cases: readonly CorpusCase[],
  recorded: RecordedSet,
  ledger: OutputLedger
): Promise<CorpusSetReport> {
  const failedCases: string[] = [];
  const score = await scoreCorpus(cases, async (c): Promise<readonly TypedRange[]> => {
    const answer = await callOnce(detector, c.text, c.knownValues, CALL_DEADLINE_MS);
    const spans = answer.ok ? ledger.accept(answer.value, c.text, `corpus case ${c.id}`) : null;
    if (spans === null) {
      failedCases.push(c.id);
      return [];
    }
    return spans;
  });
  const declared = new Set(detector.entityTypes);
  const types: Record<string, CorpusTypeReport> = {};
  for (const [type, s] of Object.entries(score.byType).sort(([a], [b]) => a.localeCompare(b))) {
    const base = Object.hasOwn(recorded.types, type) ? recorded.types[type] : undefined;
    types[type] = {
      labelled: s.labelled,
      detected: s.detected,
      recall: round(s.recall),
      precision: round(s.precision),
      declared: declared.has(type),
      baseline: base ? { recall: base.recall, precision: base.precision } : null,
    };
  }
  return { cases: cases.length, failedCases, types };
}

/**
 * Score `detector` alone on Sunrise's labelled PII corpus: recall and
 * precision per entity type, for the development and held-out sets, beside
 * core's recorded baseline. Each case is one call with the case's known
 * values (none for an `external` detector), as the runner would make it.
 *
 * Recall asks "would this value have been masked?": a value counts when
 * every character of it falls inside some span, of any type. Precision asks
 * "was this span over something personal?". See
 * `tests/fixtures/privacy/pii-corpus/score.ts`.
 */
export async function scorePrivacyDetectorOnCorpus(
  detector: PrivacyDetector
): Promise<PrivacyCorpusReport> {
  return scoreWithLedger(detector, new OutputLedger(detector));
}

async function scoreWithLedger(
  detector: PrivacyDetector,
  ledger: OutputLedger
): Promise<PrivacyCorpusReport> {
  return {
    development: await scoreSet(detector, DEVELOPMENT_CORPUS, baseline.development, ledger),
    heldOut: await scoreSet(detector, HELD_OUT_CORPUS, baseline.heldOut, ledger),
  };
}

// ---------------------------------------------------------------------------
// The kit
// ---------------------------------------------------------------------------

/**
 * Run every check on `detector` and, unless `corpus: false`, score it on the
 * PII corpus. Never throws for a detector that misbehaves: every fault is a
 * `failed` check in the report. Throws only for a bad option (a probe whose
 * value is not in its text exactly once, a non-positive timeout).
 */
export async function checkPrivacyDetector(
  detector: PrivacyDetector,
  options: ConformanceOptions = {}
): Promise<PrivacyConformanceReport> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DETECTOR_TIMEOUT_MS;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  if (!(timeoutMs > 0) || !(graceMs > 0)) {
    throw new Error('conformance kit: timeoutMs and graceMs must be positive');
  }
  if (!Number.isFinite(graceMs) || graceMs > MAX_DETECTOR_TIMEOUT_MS) {
    throw new Error(
      `conformance kit: graceMs must be finite and at most ${MAX_DETECTOR_TIMEOUT_MS}`
    );
  }
  if (timeoutMs > MAX_DETECTOR_TIMEOUT_MS) {
    throw new Error(
      `conformance kit: timeoutMs is above ${MAX_DETECTOR_TIMEOUT_MS}, which no registration may use`
    );
  }
  const probes = options.probes ?? CONFORMANCE_PROBES;
  for (const p of probes) {
    const first = p.text.indexOf(p.value);
    if (first === -1 || p.text.indexOf(p.value, first + 1) !== -1) {
      throw new Error(
        `conformance kit: a ${p.type} probe's value must occur exactly once in its text`
      );
    }
  }

  const ledger = new OutputLedger(detector);
  const offsets = await offsetsCheck(detector, probes, ledger);

  const subject = options.stalled ?? detector;
  const stalled = options.stalled !== undefined;
  // Any text will do for a stalled service; a probe keeps a real one busy.
  const sample = probes[0]?.text ?? CONFORMANCE_PROBES[0].text;
  const timed = await callAndAbort(subject, sample, undefined, timeoutMs, graceMs);
  const aborted = await callAndAbort(subject, sample, undefined, 'now', graceMs);
  // The detector's own answers from these calls are answers like any other.
  for (const [settled, label] of [
    [timed, 'timeout call'],
    [aborted, 'abort call'],
  ] as const) {
    if (!stalled && settled.kind === 'resolved' && !settled.afterAbort) {
      ledger.accept(settled.value, sample, label);
    }
  }
  const timeout = signalCheck('timeout', timed, stalled, `${graceMs} ms`);
  const abort = signalCheck('abort', aborted, stalled, `${graceMs} ms`);

  const corpus = options.corpus === false ? null : await scoreWithLedger(detector, ledger);
  const checks = [offsets, timeout, abort, ...ledger.checks()];
  return {
    detectorId: detector.id,
    passed: checks.every((c) => c.status !== 'failed'),
    checks,
    corpus,
  };
}

/**
 * Throw, listing every failed check, unless the report passed. The message
 * is written to be read in a test failure.
 */
export function assertPrivacyDetectorConforms(report: PrivacyConformanceReport): void {
  const failed = report.checks.filter((c) => c.status === 'failed');
  if (failed.length === 0) return;
  throw new Error(
    `privacy detector ${report.detectorId} does not conform:\n` +
      failed.map((c) => `  - ${c.name}: ${c.detail}`).join('\n')
  );
}
