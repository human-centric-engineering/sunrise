/**
 * Running the privacy adapters for one call (§127).
 *
 * The registry decides WHAT runs; this decides HOW: each adapter under its own
 * timeout, enforced through its abort signal; its output validated before any
 * of it is used; its failure classified and reported. Nothing here decides
 * what a failure means for the call — that is the privacy stage's job, from
 * the policy — so every function returns what happened rather than acting on
 * it.
 *
 * Nothing here logs request text or a value an adapter found. A failure is
 * logged with the adapter's id, the reason and the error's class name only,
 * because an adapter's error message may quote what it was given.
 *
 * @see .context/privacy/llm-privacy-layer.md — *When an adapter fails*
 */
import { logger } from '@/lib/logging';
import { isPrivacyServiceApproved } from '@/lib/orchestration/llm/org-provider-policy';
import {
  privacyPolicyPatchSchema,
  privacyPolicySchema,
  tightenPolicy,
} from '@/lib/privacy/adapters/policy';
import { getPrivacyAdapters } from '@/lib/privacy/adapters/registry';
import { MalformedSpansError, resolveOverlaps, validateSpans } from '@/lib/privacy/adapters/spans';
import { MEDIA_UNREADABLE_REASONS } from '@/lib/privacy/adapters/types';
import { isRecord } from '@/lib/utils';
import type {
  AttributedSpan,
  ClassifyContext,
  DetectContext,
  EntityType,
  MediaInput,
  MediaReadContext,
  MediaReadResult,
  MediaWord,
  PolicyInput,
  PrivacyEvent,
  PrivacyPolicy,
  SensitivityCategory,
  SensitivityGroup,
  SensitivityInput,
} from '@/lib/privacy/adapters/types';

/**
 * Why an adapter's contribution was lost. `not_approved` (§128 t-1247): an
 * `external` adapter the call's org has not approved, which was never called.
 */
export type AdapterFailureReason = 'timeout' | 'threw' | 'malformed' | 'aborted' | 'not_approved';

export interface AdapterFailure {
  adapterId: string;
  /**
   * Only detectors carry the flag; a policy resolver's failure is always
   * fatal. A classifier's is `false`: what its failure means is the policy's
   * to say, not the registration's (spec § Confidential content).
   */
  required: boolean;
  reason: AdapterFailureReason;
}

export interface DetectionResult {
  /** Validated, merged and sorted by start. */
  spans: AttributedSpan[];
  failures: AdapterFailure[];
}

/** What the caller supplies; the runner adds `signal` and `priorSpans` per adapter. */
export type DetectionCallContext = Omit<DetectContext, 'signal' | 'priorSpans'> & {
  /** Aborted when the whole call is abandoned. */
  signal?: AbortSignal;
  /**
   * The policy's ignored types. Their spans are dropped BEFORE overlaps are
   * merged, never after: a merged span takes one member's type, so filtering
   * afterwards would let an ignored `LOCATION` that overlaps an `ADDRESS`
   * carry the address out unmasked.
   */
  ignoredEntityTypes?: readonly EntityType[];
  /**
   * Run only the detectors with these ids, or that replaced a core detector
   * with one of them (`replace`), in registry order; all of them when absent.
   * The output guard runs just `core.rules` this way, so an app's replacement
   * of that detector changes what the guard flags too.
   */
  detectorIds?: readonly string[];
};

class AdapterTimeoutError extends Error {
  constructor() {
    super('privacy adapter timed out');
    this.name = 'AdapterTimeoutError';
  }
}

/**
 * Run `fn` with a signal that aborts after `timeoutMs` or when `outer` aborts,
 * and settle as soon as either happens — an adapter that ignores its signal
 * cannot hold the call past its timeout. A late result is discarded, and a late
 * rejection is swallowed so it never becomes an unhandled rejection.
 *
 * Not `withTimeout()` from `lib/utils/with-timeout.ts`, deliberately. That one
 * keeps waiting after its cancel signal aborts, lets a synchronous throw
 * escape, and rejects with a plain `Error` a caller could only classify by its
 * message. Changing those would change the email sends that use it.
 */
async function raceAdapter<T>(
  fn: (signal: AbortSignal) => T | Promise<T>,
  timeoutMs: number,
  outer: AbortSignal | undefined
): Promise<T> {
  // An abandoned call does not start the adapter at all.
  if (outer?.aborted) throw abortReason(outer);
  const controller = new AbortController();
  const signal = outer ? AbortSignal.any([outer, controller.signal]) : controller.signal;
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const listener = () => reject(abortReason(signal));
  signal.addEventListener('abort', listener, { once: true });
  const timer = setTimeout(() => controller.abort(new AdapterTimeoutError()), timeoutMs);
  // `.then` so a synchronous throw inside `fn` becomes a rejection here too.
  const work = Promise.resolve().then(() => fn(signal));
  work.catch(() => undefined);
  aborted.catch(() => undefined);
  try {
    return await Promise.race([work, aborted]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', listener);
  }
}

/** The abort reason as an Error; a caller may abort with anything. */
function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('aborted');
}

function classify(err: unknown, outer: AbortSignal | undefined): AdapterFailureReason {
  if (err instanceof MalformedSpansError) return 'malformed';
  if (outer?.aborted) return 'aborted';
  if (err instanceof AdapterTimeoutError) return 'timeout';
  return 'threw';
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

/**
 * May an `external` adapter be sent this call's text (§128 t-1247)? Asked
 * before every call to one, never after: a refused adapter is not started.
 * `in_process` and `self_hosted` adapters need no approval and are not asked
 * about.
 *
 * @returns `null` when it may; otherwise why not. `not_approved` when the
 *   org has not approved it. When the approval could not be read in time —
 *   the read runs under the adapter's own timeout and the call's deadline —
 *   the read's own failure (`timeout`, `threw` or `aborted`), so an approved
 *   service on a slow read is not reported as unapproved. Either way the
 *   adapter is not called.
 *
 * Logged so that the normal state does not flood the log: an optional
 * service most orgs have not approved is a debug line, a required one a
 * warning (it changes what happens to the call). A refused detector is a
 * failure in the result, which reaches the call's record and observers; a
 * refused classifier is one only when no other classifier looked at the call
 * (otherwise it is listed in `notApproved`, which the stage records on the
 * call's privacy record as `notApprovedAdapters`: degraded, not a failure).
 */
async function externalRefusal(
  adapter: { id: string; jurisdiction: string | undefined },
  orgId: string | undefined,
  required: boolean,
  kind: 'detector' | 'sensitivity classifier' | 'media processor',
  timeoutMs: number,
  outer: AbortSignal | undefined
): Promise<AdapterFailureReason | null> {
  let approved: boolean;
  try {
    approved = await raceAdapter(() => isPrivacyServiceApproved(adapter, orgId), timeoutMs, outer);
  } catch (err) {
    const reason = classify(err, outer);
    if (reason !== 'aborted') {
      logger.warn(`privacy-adapters: ${kind} refused, the org's approval could not be read`, {
        adapterId: adapter.id,
        orgId,
        required,
        reason,
        errorName: errorName(err),
      });
    }
    return reason;
  }
  if (approved) return null;
  const fields = { adapterId: adapter.id, orgId, required };
  if (required) logger.warn(`privacy-adapters: ${kind} not approved for the org`, fields);
  else logger.debug(`privacy-adapters: ${kind} not approved for the org`, fields);
  return 'not_approved';
}

/**
 * Run every registered detector over `text`, in registry order, and merge
 * what they found.
 *
 * Detectors run one after another, not in parallel, because each is handed
 * what the earlier ones found (`priorSpans`) — that is what lets a service
 * adapter run only on what local checks flagged. Each gets its own timeout.
 *
 * A detector that times out, throws, or returns anything {@link validateSpans}
 * rejects contributes nothing, and is listed in `failures` with its
 * `required` flag. If the whole call is abandoned (`ctx.signal`), the
 * remaining detectors are reported `aborted` without being run. Each
 * detector's timeout bounds that detector only: the caller bounds the whole
 * pass by passing a deadline as `ctx.signal` (`AbortSignal.timeout()`).
 *
 * An `external` detector is run only when the call's org (`ctx.orgId`, else
 * the org in tenant context) has approved it (§128 t-1247); otherwise it is
 * not called and is listed `not_approved` with its `required` flag, so the
 * stage treats it as it treats a failed detector.
 */
export async function runPrivacyDetectors(
  text: string,
  ctx: DetectionCallContext
): Promise<DetectionResult> {
  const { detectors: registered } = getPrivacyAdapters();
  const only = ctx.detectorIds ? new Set(ctx.detectorIds) : null;
  const detectors = only
    ? registered.filter(
        (r) => only.has(r.id) || (r.replacesCore !== undefined && only.has(r.replacesCore))
      )
    : registered;
  const rank = new Map(detectors.map((r, i) => [r.id, i]));
  const found: AttributedSpan[] = [];
  const failures: AdapterFailure[] = [];
  const { signal: outer, ignoredEntityTypes = [], detectorIds: _only, ...rest } = ctx;
  // Frozen once: every detector sees the same known values, and none can
  // change what a later one (or the caller) reads.
  const callCtx = {
    ...rest,
    knownValues: Object.freeze(rest.knownValues.map((v) => Object.freeze({ ...v }))),
  };
  // An external detector is another processor. It is sent the text it must
  // scan and nothing more: known values may not appear in the text at all, so
  // handing them over would disclose more than the call itself does.
  const externalCtx = { ...callCtx, knownValues: Object.freeze([]) };

  for (const registration of detectors) {
    const { detector, id, egress, jurisdiction, required, timeoutMs, entityTypes } = registration;
    const base = egress === 'external' ? externalCtx : callCtx;
    if (outer?.aborted) {
      failures.push({ adapterId: id, required, reason: 'aborted' });
      continue;
    }
    const refused =
      egress === 'external'
        ? await externalRefusal(
            { id, jurisdiction },
            rest.orgId,
            required,
            'detector',
            timeoutMs,
            outer
          )
        : null;
    if (refused !== null) {
      failures.push({ adapterId: id, required, reason: refused });
      continue;
    }
    try {
      // The spans are frozen by validateSpans; the array is frozen here.
      const priorSpans = Object.freeze([...found]);
      const result = await raceAdapter(
        (signal) => detector.detect({ text }, { ...base, signal, priorSpans }),
        timeoutMs,
        outer
      );
      found.push(...validateSpans(result, text, id, new Set(entityTypes)));
    } catch (err) {
      const reason = classify(err, outer);
      failures.push({ adapterId: id, required, reason });
      logger.warn('privacy-adapters: detector failed', {
        adapterId: id,
        required,
        reason,
        errorName: errorName(err),
        ...(err instanceof MalformedSpansError ? { detail: err.reason } : {}),
      });
    }
  }

  const ignored = new Set(ignoredEntityTypes);
  const acted = found.filter((s) => !ignored.has(s.type));
  return { spans: resolveOverlaps(acted, rank), failures };
}

export interface PolicyResult {
  policy: PrivacyPolicy;
  /**
   * Resolvers that threw, timed out or returned something that is not a
   * policy. A failed resolver might have tightened the policy, so the caller
   * cannot treat `policy` as complete while this is non-empty.
   */
  failures: AdapterFailure[];
}

/**
 * Apply every registered policy resolver to `base`, in registration order.
 * Each sees the policy so far and can only tighten it ({@link tightenPolicy}).
 * A resolver that returns `undefined` or `null` changes nothing; one that
 * returns anything else that is not a policy is a failure.
 */
export async function resolvePrivacyPolicy(
  base: PrivacyPolicy,
  input: PolicyInput,
  signal?: AbortSignal
): Promise<PolicyResult> {
  const { policyResolvers } = getPrivacyAdapters();
  // The base comes from settings, which the stage reads and is responsible
  // for. An invalid one is a bug, and a bug refuses: an unknown mode would
  // otherwise rank as looser than `off`.
  const checked = privacyPolicySchema.safeParse(base);
  if (!checked.success)
    throw new Error('resolvePrivacyPolicy: the base policy is not a valid policy');
  let policy: PrivacyPolicy = checked.data;
  const failures: AdapterFailure[] = [];
  const frozenInput = Object.freeze({ ...input });
  for (const { resolver, id, timeoutMs } of policyResolvers) {
    try {
      // A copy, frozen: the policy so far is the thing a resolver must not be
      // able to loosen, and mutating the object it was handed would do that.
      const current = Object.freeze({
        ...policy,
        ignoredEntityTypes: Object.freeze([...policy.ignoredEntityTypes]),
      });
      const patch: unknown = await raceAdapter(
        (adapterSignal) => resolver.resolve(frozenInput, current, { signal: adapterSignal }),
        timeoutMs,
        signal
      );
      // "No change", however a fork's resolver happens to spell it.
      if (patch === undefined || patch === null) continue;
      const parsed = privacyPolicyPatchSchema.safeParse(patch);
      if (!parsed.success) {
        failures.push({ adapterId: id, required: true, reason: 'malformed' });
        logger.warn('privacy-adapters: policy resolver returned a value that is not a policy', {
          adapterId: id,
        });
        continue;
      }
      policy = tightenPolicy(policy, parsed.data);
    } catch (err) {
      const reason = classify(err, signal);
      failures.push({ adapterId: id, required: true, reason });
      logger.warn('privacy-adapters: policy resolver failed', {
        adapterId: id,
        reason,
        errorName: errorName(err),
      });
    }
  }
  return { policy, failures };
}

/**
 * Tell every observer what happened. Fire-and-forget: an observer cannot
 * delay, change or fail the call, and its failure is logged and dropped. They
 * share one frozen copy, so none can alter what another receives.
 */
export function notifyPrivacyObservers(event: PrivacyEvent): void {
  const { observers } = getPrivacyAdapters();
  if (observers.length === 0) return;
  const copy = Object.freeze({
    ...event,
    counts: Object.freeze({ ...event.counts }),
    failedAdapters: Object.freeze([...event.failedAdapters]),
  });
  for (const { observer, id } of observers) {
    void Promise.resolve()
      .then(() => observer.observe(copy))
      .catch((err: unknown) => {
        logger.warn('privacy-adapters: observer failed', {
          adapterId: id,
          errorName: errorName(err),
        });
      });
  }
}

/** One category found in a call, with the group its policy comes from. */
export interface ClassifiedCategory {
  category: SensitivityCategory;
  group: SensitivityGroup;
}

export interface ClassificationResult {
  /** Every category any classifier found, once each, sorted by category. */
  categories: ClassifiedCategory[];
  failures: AdapterFailure[];
  /**
   * Outside classifiers the call's org has not approved, which were not
   * called (§128 t-1247). Not failures while another classifier looked at
   * the call; when none did, they are in `failures` as `not_approved`.
   */
  notApproved: string[];
}

/** Thrown inside the runner when a classifier's answer is not a list of declared findings. */
class MalformedFindingsError extends Error {
  constructor(readonly reason: string) {
    super(`malformed sensitivity findings: ${reason}`);
    this.name = 'MalformedFindingsError';
  }
}

/** The categories in `result`, each checked against what the classifier declared. */
function validateFindings(
  result: unknown,
  declared: Readonly<Record<SensitivityCategory, SensitivityGroup>>
): SensitivityCategory[] {
  if (!Array.isArray(result)) throw new MalformedFindingsError('not an array');
  const findings: readonly unknown[] = result;
  const found: SensitivityCategory[] = [];
  for (const finding of findings) {
    const category: unknown =
      finding !== null && typeof finding === 'object' && 'category' in finding
        ? finding.category
        : undefined;
    if (typeof category !== 'string') throw new MalformedFindingsError('a finding has no category');
    if (!Object.prototype.hasOwnProperty.call(declared, category)) {
      throw new MalformedFindingsError('a finding names a category the classifier did not declare');
    }
    found.push(category);
  }
  return found;
}

/**
 * Run every registered sensitivity classifier over `input`, in parallel, each
 * under its own timeout, and union what they found (§130).
 *
 * A classifier that times out, throws, or returns anything but findings of
 * categories it declared contributes nothing and is listed in `failures`. If
 * the call is abandoned (`ctx.signal`), every classifier still running is
 * reported `aborted`. Nothing about where in the call a category was found
 * comes back: policy acts on the whole call. An `external` classifier the
 * call's org has not approved is not called (§128 t-1247): it is listed in
 * `notApproved`, and is a `not_approved` failure only when no other
 * classifier looked at the call.
 */
export async function runSensitivityClassifiers(
  input: SensitivityInput,
  ctx: Omit<ClassifyContext, 'signal'> & {
    signal?: AbortSignal;
    /**
     * Leave out `external` classifiers. For a call the layer otherwise
     * forwards untouched (mode `off`, or a local provider it skips): sending
     * its text to another processor would be the only place it went beyond
     * the provider the operator chose.
     */
    inHouseOnly?: boolean;
  }
): Promise<ClassificationResult> {
  const { classifiers: registered } = getPrivacyAdapters();
  const { signal: outer, inHouseOnly = false, ...rest } = ctx;
  const classifiers = inHouseOnly ? registered.filter((r) => r.egress !== 'external') : registered;
  // Frozen once: every classifier sees the same parts, and none can change
  // what another (or the caller) reads.
  const frozen: SensitivityInput = Object.freeze({
    parts: Object.freeze(input.parts.map((p) => Object.freeze({ ...p }))),
  });
  const settled = await Promise.all(
    classifiers.map(async ({ classifier, id, egress, jurisdiction, categories, timeoutMs }) => {
      if (outer?.aborted) {
        return { id, ok: false as const, reason: 'aborted' as const };
      }
      const refused =
        egress === 'external'
          ? await externalRefusal(
              { id, jurisdiction },
              rest.orgId,
              false,
              'sensitivity classifier',
              timeoutMs,
              outer
            )
          : null;
      if (refused !== null) return { id, ok: false as const, reason: refused };
      try {
        const result: unknown = await raceAdapter(
          (signal) => classifier.classify(frozen, { ...rest, signal }),
          timeoutMs,
          outer
        );
        return { id, ok: true as const, found: validateFindings(result, categories), categories };
      } catch (err) {
        const reason =
          err instanceof MalformedFindingsError ? ('malformed' as const) : classify(err, outer);
        logger.warn('privacy-adapters: sensitivity classifier failed', {
          adapterId: id,
          reason,
          errorName: errorName(err),
          ...(err instanceof MalformedFindingsError ? { detail: err.reason } : {}),
        });
        return { id, ok: false as const, reason };
      }
    })
  );
  const groups = new Map<SensitivityCategory, SensitivityGroup>();
  const failures: AdapterFailure[] = [];
  const notApproved: string[] = [];
  // An outside classifier the org has not approved is, for this org, not
  // registered (ruling 4: skipped) — unless nothing else looked at the call,
  // when it is a failure, so a strict policy still fails closed.
  const anotherLooked = settled.some((o) => o.ok || o.reason !== 'not_approved');
  for (const outcome of settled) {
    if (!outcome.ok) {
      if (outcome.reason === 'not_approved' && anotherLooked) {
        notApproved.push(outcome.id);
        continue;
      }
      failures.push({ adapterId: outcome.id, required: false, reason: outcome.reason });
      continue;
    }
    for (const category of outcome.found) groups.set(category, outcome.categories[category]);
  }
  const categories = [...groups]
    .map(([category, group]) => ({ category, group }))
    .sort((a, b) => a.category.localeCompare(b.category));
  return { categories, failures, notApproved };
}

// ---------------------------------------------------------------------------
// Media processors (§129)
// ---------------------------------------------------------------------------

/** What reading one file came to. */
export interface MediaReadOutcome {
  /**
   * The read that won: the first processor's text or words. When none read
   * the file, the first `unreadable` answer, or `other` when every processor
   * failed, or `unsupported` when none declares the type.
   */
  result: MediaReadResult;
  /** The processor whose answer `result` is; `null` when none answered. */
  processorId: string | null;
  /**
   * Processors that timed out, threw, answered something that is not a
   * result, or were not approved for the org (`not_approved`, never called).
   * Each handed the file on to the next.
   */
  failures: AdapterFailure[];
}

/** Thrown inside the runner when a processor's answer is not a {@link MediaReadResult}. */
class MalformedMediaResultError extends Error {
  constructor(readonly reason: string) {
    super(`malformed media result: ${reason}`);
    this.name = 'MalformedMediaResultError';
  }
}

/** The longest `detail` an unreadable answer may carry into the log. */
const MEDIA_DETAIL_MAX = 200;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function checkWord(value: unknown, width: number, height: number): MediaWord {
  if (!isRecord(value)) throw new MalformedMediaResultError('a word is not an object');
  const word = value;
  const box = word.box;
  if (typeof word.text !== 'string') throw new MalformedMediaResultError('a word has no text');
  if (!isFiniteNumber(word.confidence) || word.confidence < 0 || word.confidence > 1) {
    throw new MalformedMediaResultError('a word confidence is not between 0 and 1');
  }
  if (!isRecord(box)) throw new MalformedMediaResultError('a word has no box');
  const { x, y, width: w, height: h } = box;
  if (
    !isFiniteNumber(x) ||
    !isFiniteNumber(y) ||
    !isFiniteNumber(w) ||
    !isFiniteNumber(h) ||
    x < 0 ||
    y < 0 ||
    w < 0 ||
    h < 0 ||
    x + w > width ||
    y + h > height
  ) {
    throw new MalformedMediaResultError('a word box is not inside the image');
  }
  return Object.freeze({
    text: word.text,
    box: Object.freeze({ x, y, width: w, height: h }),
    confidence: word.confidence,
  });
}

/**
 * The processor's answer, checked and copied, or a throw. An image is read
 * to words and boxes, never to plain text (core paints by box), and any
 * other file to text; either may be `unreadable`.
 */
function validateMediaResult(value: unknown, mediaType: string): MediaReadResult {
  if (!isRecord(value)) throw new MalformedMediaResultError('not a result');
  const result = value;
  const isImage = mediaType.startsWith('image/');
  if (result.kind === 'unreadable') {
    const reason = MEDIA_UNREADABLE_REASONS.find((r) => r === result.reason);
    if (reason === undefined) throw new MalformedMediaResultError('an unknown unreadable reason');
    const detail =
      typeof result.detail === 'string' && result.detail.trim() !== ''
        ? result.detail.slice(0, MEDIA_DETAIL_MAX)
        : undefined;
    return Object.freeze({
      kind: 'unreadable' as const,
      reason,
      ...(detail !== undefined ? { detail } : {}),
    });
  }
  if (result.kind === 'document' && !isImage) {
    if (typeof result.text !== 'string') throw new MalformedMediaResultError('no text');
    const pages: unknown = result.pagesWithoutText;
    const list: number[] = [];
    if (pages !== undefined) {
      if (!Array.isArray(pages)) {
        throw new MalformedMediaResultError('pagesWithoutText is not a list of page numbers');
      }
      for (const n of pages) {
        if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0) {
          throw new MalformedMediaResultError('pagesWithoutText is not a list of page numbers');
        }
        list.push(n);
      }
    }
    return Object.freeze({
      kind: 'document' as const,
      text: result.text,
      ...(list.length > 0 ? { pagesWithoutText: Object.freeze(list) } : {}),
    });
  }
  if (result.kind === 'image' && isImage) {
    const { width, height, words } = result;
    if (!isFiniteNumber(width) || !isFiniteNumber(height) || width <= 0 || height <= 0) {
      throw new MalformedMediaResultError('the image size is not positive');
    }
    if (!Array.isArray(words)) throw new MalformedMediaResultError('words is not a list');
    return Object.freeze({
      kind: 'image' as const,
      width,
      height,
      words: Object.freeze(words.map((w: unknown) => checkWord(w, width, height))),
    });
  }
  throw new MalformedMediaResultError(
    isImage ? 'an image must be read to words' : 'a document must be read to text'
  );
}

/**
 * Offer one file to the media processors that declare its type, in the
 * registry's order (the app's before core's), and return the first that
 * reads it (§129).
 *
 * Each gets its own copy of the bytes, under its own timeout. One that says
 * it could not read the file, fails, or answers something that is not a
 * result hands the file to the next; so does an `external` one the call's
 * org has not approved, which is never called. Nothing here logs the file or
 * its text: a failure is logged with the processor's id, the reason and the
 * error's class name.
 *
 * `inHouseOnly` leaves `external` processors out, as for classifiers: for a
 * call the layer forwards untouched (mode `off`, or a local provider it
 * skips), sending the file to another company would be the one place it went
 * beyond the provider the operator chose.
 */
export async function readMedia(
  input: MediaInput,
  ctx: Omit<MediaReadContext, 'signal'> & { signal?: AbortSignal; inHouseOnly?: boolean }
): Promise<MediaReadOutcome> {
  const { mediaProcessors } = getPrivacyAdapters();
  const { signal: outer, inHouseOnly = false, ...rest } = ctx;
  const candidates = mediaProcessors.filter(
    (p) => p.mediaTypes.includes(input.mediaType) && !(inHouseOnly && p.egress === 'external')
  );
  const failures: AdapterFailure[] = [];
  let firstUnreadable: { result: MediaReadResult; processorId: string } | null = null;
  for (const { processor, id, egress, jurisdiction, timeoutMs } of candidates) {
    if (outer?.aborted) {
      failures.push({ adapterId: id, required: false, reason: 'aborted' });
      continue;
    }
    const refused =
      egress === 'external'
        ? await externalRefusal(
            { id, jurisdiction },
            rest.orgId,
            false,
            'media processor',
            timeoutMs,
            outer
          )
        : null;
    if (refused !== null) {
      failures.push({ adapterId: id, required: false, reason: refused });
      continue;
    }
    try {
      const answer: unknown = await raceAdapter(
        (signal) =>
          processor.read(
            { mediaType: input.mediaType, bytes: new Uint8Array(input.bytes) },
            { ...rest, signal }
          ),
        timeoutMs,
        outer
      );
      const result = validateMediaResult(answer, input.mediaType);
      if (result.kind !== 'unreadable') return { result, processorId: id, failures };
      firstUnreadable ??= { result, processorId: id };
    } catch (err) {
      const reason = err instanceof MalformedMediaResultError ? 'malformed' : classify(err, outer);
      failures.push({ adapterId: id, required: false, reason });
      logger.warn('privacy-adapters: media processor failed', {
        adapterId: id,
        mediaType: input.mediaType,
        reason,
        errorName: errorName(err),
        ...(err instanceof MalformedMediaResultError ? { detail: err.reason } : {}),
      });
    }
  }
  if (firstUnreadable) return { ...firstUnreadable, failures };
  return {
    result: { kind: 'unreadable', reason: candidates.length === 0 ? 'unsupported' : 'other' },
    processorId: null,
    failures,
  };
}
