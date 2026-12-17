/**
 * LLM privacy layer — the adapter contracts (§127).
 *
 * Every stage of the privacy layer sits behind one of these interfaces, and
 * Sunrise's own local implementation of each is just the default adapter,
 * registered through the same registry an app uses
 * (`lib/privacy/adapters/registry.ts`). If an app cannot do something through
 * an adapter, neither can core.
 *
 * Six slots: the four §127 consumes, `SensitivityClassifier`, which arrived
 * with the sensitive-content routing feature that consumes it (§130), and
 * `MediaProcessor`, which arrived with attachments (§129): it reads a chat
 * attachment so core can check it like typed text.
 *
 * Type-only module: no runtime imports, so a fork's `lib/app/` scaffold can
 * import from here without pulling the registry's module graph in.
 *
 * @see .context/privacy/llm-privacy-layer.md — the binding spec
 */

// ---------------------------------------------------------------------------
// Entity types
// ---------------------------------------------------------------------------

/**
 * The entity types Sunrise's own detectors find. A detector may declare types
 * beyond these (a fork's country ID rules, say): any name matching
 * {@link ENTITY_TYPE_PATTERN} is valid, provided the detector that reports it
 * declared it in {@link PrivacyDetector.entityTypes}.
 */
export const CORE_ENTITY_TYPES = [
  'PERSON',
  'ORG',
  'EMAIL',
  'PHONE',
  'ADDRESS',
  'POSTCODE',
  'UK_NINO',
  'NHS_NUMBER',
  'SORT_CODE',
  'BANK_ACCOUNT',
  'IBAN',
  'CARD_NUMBER',
  'UK_UTR',
  'UK_VAT',
  'UK_PASSPORT',
  'UK_DRIVING_LICENCE',
  'IP_ADDRESS',
  'SECRET',
  'DATE_OF_BIRTH',
  'DATE',
  'LOCATION',
] as const;

export type CoreEntityType = (typeof CORE_ENTITY_TYPES)[number];

/**
 * An entity type name. Upper snake case, because it becomes part of the
 * placeholder the model sees (`PERSON_1`): anything else would let a detector
 * put arbitrary text into the prompt.
 */
export type EntityType = string;

/** What a valid {@link EntityType} looks like. */
export const ENTITY_TYPE_PATTERN = /^[A-Z][A-Z0-9_]{0,39}$/;

// ---------------------------------------------------------------------------
// Detector
// ---------------------------------------------------------------------------

/**
 * Where an adapter sends the text it is given.
 *
 * - `in_process` — never leaves this process (Sunrise's own tiers).
 * - `self_hosted` — a service the operator runs (a Presidio container).
 * - `external` — another processor (a cloud API). This is the case the layer
 *   exists to govern: at `TENANCY_MODE=multi` the runner calls one only for an
 *   org that approved it and, if the org is held to some countries, whose
 *   `jurisdiction` is one of them (§128, `isPrivacyServiceApproved`). The
 *   install org and a `single` install need no approval.
 */
export const ADAPTER_EGRESS_VALUES = ['in_process', 'self_hosted', 'external'] as const;

export type AdapterEgress = (typeof ADAPTER_EGRESS_VALUES)[number];

/**
 * One match a detector found.
 *
 * **Offsets are JavaScript string indices** — UTF-16 code units, as
 * `String.prototype.slice` takes them. A service in another language usually
 * counts code points instead, and the two disagree after any emoji or other
 * astral character: an adapter that passes such offsets through masks the
 * wrong text and leaves the real value in the prompt. Convert at the adapter.
 */
export interface DetectedSpan {
  type: EntityType;
  /** Inclusive start index. */
  start: number;
  /** Exclusive end index. */
  end: number;
  /**
   * 0–1. Doubles as specificity when spans overlap: the higher one names the
   * merged span's type. A checksum-valid match reports 1, a known value a
   * little less, a list guess well below — see the spec's *Overlaps*.
   */
  confidence: number;
  /**
   * True when the detector matched this only because it learned the value
   * from elsewhere in the same text: a surname after the full name, a
   * company's short form after its full name (§127 t-1018). Not a value it
   * would report standing alone, such as a known first name. It is
   * masked and refused like any other span. A refusal under `block` does not
   * count it when it says which messages held personal details, so the
   * message the value was learned from is the one that is placed. Leave it
   * out for a value found where it stands.
   */
  learned?: boolean;
}

/** A span after the layer has accepted it, carrying which adapter found it. */
export interface AttributedSpan extends DetectedSpan {
  /** The detector's id. */
  source: string;
}

/** A value the layer already knows belongs to someone in this call. */
export interface KnownValue {
  type: EntityType;
  value: string;
}

/** The text to scan. */
export interface DetectInput {
  text: string;
}

/** What a detector is told about the call it is scanning for. */
export interface DetectContext {
  /**
   * Aborted when the layer's per-adapter timeout fires, or when the call
   * itself is abandoned. An adapter that does I/O must honour it.
   */
  signal: AbortSignal;
  /** The privacy scope this scan belongs to (a conversation or execution). */
  scopeId: string;
  orgId?: string;
  agentId?: string;
  /** What core already knows, so a service adapter can use it too. */
  knownValues: readonly KnownValue[];
  /** What earlier adapters in this run found, already validated. */
  priorSpans: readonly AttributedSpan[];
}

/**
 * What `health()` reports, shown in the Health column of the Privacy adapters
 * card on the orchestration settings page (§128 t-1248).
 */
export interface AdapterHealth {
  ok: boolean;
  /** Shown to an admin. Must not contain request text. */
  detail?: string;
}

/** Finds spans in text. Many run per call; their results are merged. */
export interface PrivacyDetector {
  /** Unique across the registry. Core's are `core.*`; use your own prefix. */
  id: string;
  egress: AdapterEgress;
  /**
   * Where an `external` service processes data, e.g. `'UK'`, `'EU'`, `'US'`.
   * A short code, upper-cased at registration; one that is not throws. With
   * none, the adapter matches no org's country restriction.
   */
  jurisdiction?: string;
  /** Every type this detector may report. A span of any other type is rejected. */
  entityTypes: readonly EntityType[];
  /** BCP 47 tags, if the detector only handles some languages. */
  languages?: readonly string[];
  detect(input: DetectInput, ctx: DetectContext): Promise<readonly DetectedSpan[]>;
  health?(): Promise<AdapterHealth>;
}

// ---------------------------------------------------------------------------
// Token strategy
// ---------------------------------------------------------------------------

/**
 * One scope's placeholder map: a chat turn's, a workflow step's, or a single
 * provider call's when it runs outside any scope. Created on the first masked
 * call in the scope, used by every masked call after it there, and discarded
 * with the scope, unless the strategy is persistent. So a value keeps its
 * placeholder across a turn's tool loop.
 */
export interface TokenSession {
  /**
   * The placeholder for `value`. The same value returns the same placeholder
   * for the life of the session.
   *
   * **Written as `[TYPE_n]`** — `formatPlaceholder()` in
   * `lib/privacy/pii/token-strategy.ts`. Restoring, its leniency (a missing
   * bracket, a possessive) and the masking of text that already looks like a
   * placeholder all read that grammar, so a strategy that writes another form
   * would have its placeholders reach the user unrestored.
   */
  placeholderFor(type: EntityType, value: string): string;
  /** The value behind a placeholder this session issued, or `undefined`. */
  valueFor(placeholder: string): string | undefined;
  /** Every placeholder issued so far, in the order they were issued. */
  entries(): readonly { placeholder: string; type: EntityType; value: string }[];
}

interface TokenStrategyBase {
  id: string;
  /** Start one scope's session (see {@link TokenSession}). */
  createSession(ctx: { scopeId: string; orgId?: string }): TokenSession;
}

/**
 * Decides what a placeholder looks like and how it maps back. Exactly one is
 * active.
 *
 * A strategy that stores the map between calls stores personal data, so it
 * must say so and say where: its tables then need a `SUBJECT_DATA_SOURCES`
 * row and an erasure path like any other personal-data table (CLAUDE.md,
 * "New `User` relations"). The registry refuses a persistent strategy that
 * names no table.
 */
export type PrivacyTokenStrategy =
  | (TokenStrategyBase & { persistent: false })
  | (TokenStrategyBase & {
      persistent: true;
      /** The Prisma models the map is stored in. */
      storesIn: readonly string[];
    });

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

/**
 * What the layer does to a call. Listed least to most strict; see
 * {@link PRIVACY_MODES_BY_STRICTNESS}.
 *
 * - `off` — nothing. The call is untouched.
 * - `detect` — scan and count; send the call unchanged.
 * - `pseudonymise` — replace identifiers with placeholders, restore them in
 *   the reply and in tool-call arguments.
 * - `redact` — replace identifiers, never restore.
 * - `block` — refuse a call that contains any.
 */
export const PRIVACY_MODES_BY_STRICTNESS = [
  'off',
  'detect',
  'pseudonymise',
  'redact',
  'block',
] as const;

export type PrivacyMode = (typeof PRIVACY_MODES_BY_STRICTNESS)[number];

/** What to do when a detector fails. `block` is the stricter. */
export const DETECTOR_FAILURE_ACTIONS = ['fallback', 'block'] as const;

export type DetectorFailureAction = (typeof DETECTOR_FAILURE_ACTIONS)[number];

/**
 * What the layer does with a call that holds confidential content of one
 * group (§130). Listed least to most strict; a call flagged in both groups is
 * held to the stricter of their two policies.
 *
 * - `allow` — send it, and record what was found.
 * - `warn` — send it, and tell the user once per conversation per group.
 * - `approved_only` — send it only to a provider ticked "Trusted with
 *   confidential content", or a local one.
 * - `local_only` — send it only to a local provider.
 * - `block` — refuse it, whatever the provider.
 */
export const CONFIDENTIAL_POLICIES_BY_STRICTNESS = [
  'allow',
  'warn',
  'approved_only',
  'local_only',
  'block',
] as const;

export type ConfidentialPolicy = (typeof CONFIDENTIAL_POLICIES_BY_STRICTNESS)[number];

/** The resolved policy for one call. */
export interface PrivacyPolicy {
  mode: PrivacyMode;
  /**
   * Entity types left alone. Every other type the detectors find is acted on.
   * A list of exclusions rather than inclusions, so a type a new detector
   * introduces is protected by default.
   */
  ignoredEntityTypes: readonly EntityType[];
  /** Apply the layer to `isLocal` providers too. Off by default: the text never leaves. */
  protectLocalProviders: boolean;
  /** When a detector fails: carry on with the rest (`fallback`) or refuse the call. */
  onDetectorFailure: DetectorFailureAction;
  /** What a call holding confidential content of the Personal group may do (§130). */
  confidentialPersonal: ConfidentialPolicy;
  /** What a call holding confidential content of the Commercial group may do (§130). */
  confidentialCommercial: ConfidentialPolicy;
}

/** What a resolver is told about the call. */
export interface PolicyInput {
  orgId?: string;
  agentId?: string;
  userId?: string;
  providerSlug: string;
  isLocalProvider: boolean;
}

/**
 * Decides policy for a call. Many may run. **A resolver can only make policy
 * stricter**: the layer combines its answer with the current one field by
 * field and keeps the stricter value, so a resolver that returns a looser
 * policy changes nothing. It never needs to be trusted to get that right.
 */
export interface PrivacyPolicyResolver {
  id: string;
  /**
   * Return the fields to tighten, `{}` or `undefined` for no change. `signal`
   * aborts at the resolver's timeout or when the call is abandoned; a resolver
   * that does I/O must honour it.
   */
  resolve(
    input: PolicyInput,
    current: PrivacyPolicy,
    ctx: { signal: AbortSignal }
  ): PolicyResolution | Promise<PolicyResolution>;
}

/** What a resolver returns: the fields to tighten, or nothing to change. */
export type PolicyResolution = Partial<PrivacyPolicy> | undefined;

// ---------------------------------------------------------------------------
// Observer
// ---------------------------------------------------------------------------

/**
 * What happened to one call. Counts and ids only: no value the layer found,
 * and no request text, ever reaches an observer.
 */
export interface PrivacyEvent {
  scopeId: string;
  orgId?: string;
  agentId?: string;
  providerSlug: string;
  mode: PrivacyMode;
  /** Spans acted on, by entity type. */
  counts: Readonly<Record<EntityType, number>>;
  /** A detector failed or timed out and the call went ahead without it. */
  degraded: boolean;
  /** Ids of the adapters that failed. */
  failedAdapters: readonly string[];
  outcome: 'sent' | 'refused' | 'skipped';
}

/** Receives a {@link PrivacyEvent} per call. Cannot affect the call. */
export interface PrivacyObserver {
  id: string;
  observe(event: PrivacyEvent): void | Promise<void>;
}

// ---------------------------------------------------------------------------
// Sensitivity classifier (§130)
// ---------------------------------------------------------------------------

/**
 * The two kinds of confidential content, each with its own policy.
 *
 * - `personal` — someone else's personal data, mostly the UK GDPR special
 *   categories and criminal records. The person it is about did not choose to
 *   share it with a model vendor.
 * - `commercial` — the organisation's own secrets (an unannounced launch, a
 *   deal). The organisation decides who sees them, and a contract with the
 *   provider is what protects them.
 */
export const SENSITIVITY_GROUPS = ['personal', 'commercial'] as const;

export type SensitivityGroup = (typeof SENSITIVITY_GROUPS)[number];

/** The categories Sunrise's own classifier reports, and the group of each. */
export const CORE_SENSITIVITY_CATEGORIES = {
  health: 'personal',
  ethnicity: 'personal',
  religion: 'personal',
  politics: 'personal',
  trade_union: 'personal',
  sexuality: 'personal',
  criminal: 'personal',
  hr_matter: 'personal',
  legal_matter: 'personal',
  personal_finance: 'personal',
  not_public: 'commercial',
  deal: 'commercial',
  restructuring: 'commercial',
  business_distress: 'commercial',
  litigation: 'commercial',
} as const satisfies Record<string, SensitivityGroup>;

export type CoreSensitivityCategory = keyof typeof CORE_SENSITIVITY_CATEGORIES;

/**
 * A category name. Lower snake case: it is shown to an admin on the trace and
 * stored in message metadata, so a classifier must not be able to put
 * arbitrary text there.
 */
export type SensitivityCategory = string;

/** What a valid {@link SensitivityCategory} looks like. */
export const SENSITIVITY_CATEGORY_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;

/**
 * Where a part of the call came from. `embedding` is an embedding call's
 * input, which carries what a user wrote (a search query) or a reply to it.
 */
export type SensitivityPartRole = 'system' | 'user' | 'assistant' | 'tool' | 'embedding';

/** One piece of what the call sends. */
export interface SensitivityPart {
  role: SensitivityPartRole;
  text: string;
}

/** What a classifier is given: every text part of the call, in order. */
export interface SensitivityInput {
  parts: readonly SensitivityPart[];
}

/** What a classifier is told about the call. */
export interface ClassifyContext {
  /**
   * Aborted at the classifier's timeout, the stage's pass deadline, or when
   * the call is abandoned. A classifier that does I/O must honour it.
   */
  signal: AbortSignal;
  /** The privacy scope this call belongs to (a conversation or execution). */
  scopeId: string;
  orgId?: string;
  agentId?: string;
}

/**
 * One category a classifier found in the call. An object, so a later field
 * (a confidence) is additive.
 */
export interface SensitivityFinding {
  category: SensitivityCategory;
}

/**
 * Says what kinds of confidential content a call holds. Many run per call, in
 * parallel; their findings are unioned. No offsets and no text come back:
 * policy acts on the whole call, and nothing about where the content was is
 * recorded.
 */
export interface SensitivityClassifier {
  /** Unique across the registry. Core's are `core.*`; use your own prefix. */
  id: string;
  egress: AdapterEgress;
  /** Where an `external` service processes data, e.g. `'UK'`, `'EU'`, `'US'`. */
  jurisdiction?: string;
  /**
   * Every category this classifier may report, and the group each belongs to.
   * A finding of any other category is rejected. A category another
   * classifier already declared must be declared in the same group.
   */
  categories: Readonly<Record<SensitivityCategory, SensitivityGroup>>;
  classify(input: SensitivityInput, ctx: ClassifyContext): Promise<readonly SensitivityFinding[]>;
  health?(): Promise<AdapterHealth>;
}

// ---------------------------------------------------------------------------
// Media processor (§129)
// ---------------------------------------------------------------------------

/**
 * Why a processor could not read a file. A reason, never the file's text.
 *
 * - `no_text_layer` — a PDF whose pages carry no text (a scan), or an
 *   image in which no text was found.
 * - `unsupported` — the processor does not read this kind of file (core's
 *   reads no animated image).
 * - `corrupt` — the file could not be opened as what it says it is.
 * - `too_large` — past what the processor will read.
 * - `low_confidence` — read, but not well enough to trust what was read.
 *   Core also decides this itself from an image's words, whichever
 *   processor read them.
 * - `other` — anything else; say more in `detail`.
 */
export const MEDIA_UNREADABLE_REASONS = [
  'no_text_layer',
  'unsupported',
  'corrupt',
  'too_large',
  'low_confidence',
  'other',
] as const;

export type MediaUnreadableReason = (typeof MEDIA_UNREADABLE_REASONS)[number];

/** What a processor is given: the file's bytes and its media type, never its name. */
export interface MediaInput {
  /** The media type the upload declared, lower case, e.g. `application/pdf`. */
  mediaType: string;
  /** The file. A copy: a processor may not change what is sent. */
  bytes: Uint8Array;
}

/** What a processor is told about the call it reads for. */
export interface MediaReadContext {
  /** Aborted at the processor's timeout or when the turn is abandoned. A processor that does I/O must honour it. */
  signal: AbortSignal;
  /** The privacy scope this read belongs to (a conversation). */
  scopeId: string;
  orgId?: string;
  agentId?: string;
}

/**
 * A rectangle on an image, in **pixels of the image as stored** (before any
 * EXIF rotation is applied), with the origin at its **top-left corner**, `x`
 * growing to the right and `y` downwards. Whole or fractional pixels.
 */
export interface MediaBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One word read from an image, where it is, and how sure the reader is. */
export interface MediaWord {
  text: string;
  box: MediaBox;
  /** 0–1. */
  confidence: number;
}

/** A document read to text. */
export interface MediaDocumentText {
  kind: 'document';
  /** The document's text, in reading order. May be empty: a blank file. */
  text: string;
  /**
   * Pages left out because they carried no text (a scanned page in a PDF
   * that otherwise has a text layer), 1-indexed. Omitted when none.
   */
  pagesWithoutText?: readonly number[];
}

/** An image read to words. */
export interface MediaImageText {
  kind: 'image';
  /** The image's size, in the units of every box. */
  width: number;
  height: number;
  /** Every word read, in reading order. Empty: an image with no text. */
  words: readonly MediaWord[];
}

/** The processor could not read the file. */
export interface MediaUnreadable {
  kind: 'unreadable';
  reason: MediaUnreadableReason;
  /** For the log. Never the file's text. */
  detail?: string;
}

/** What a read returns. */
export type MediaReadResult = MediaDocumentText | MediaImageText | MediaUnreadable;

/**
 * Reads an attachment so core can check it (§129). A processor **only
 * reads**: it returns a document's text, an image's words with their boxes,
 * or says it could not. Core does the detecting, the masking, the painting
 * and the policy.
 *
 * For a media type, an app's processor that declares it is asked before
 * core's (`core.media`). The first that reads the file wins; one that says it
 * could not, fails or is not approved for the org passes the file to the next.
 */
export interface MediaProcessor {
  /** Unique across the registry. Core's are `core.*`; use your own prefix. */
  id: string;
  egress: AdapterEgress;
  /** Where an `external` service processes files, e.g. `'UK'`, `'EU'`, `'US'`. */
  jurisdiction?: string;
  /** Every media type it reads, lower case, e.g. `['application/pdf']`. */
  mediaTypes: readonly string[];
  read(input: MediaInput, ctx: MediaReadContext): Promise<MediaReadResult>;
  health?(): Promise<AdapterHealth>;
}
