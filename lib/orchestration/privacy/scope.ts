/**
 * The privacy scope: what the privacy stage knows about the call it is
 * looking at (§127).
 *
 * A chat turn or a workflow execution enters a scope, and every provider call
 * made inside it, by the turn itself or by a capability, a summariser or an
 * embedding it starts, reads that scope from the provider-manager Proxy. The
 * scope says who the call is for (org, agent, user), what the layer already
 * knows about the people in it (`knownValues`, for tier B), and collects what
 * the stage found across the calls (`tally`), which the turn writes to its
 * message metadata and the engine to each step's trace entry.
 *
 * **One store per process, on `globalThis`**, like the tenant, subject and
 * paid-call stores (`lib/tenancy/context.ts`, #1138). The capability
 * dispatcher runs the instrumentation graph's code, so with a module-level
 * store a model call a capability makes mid-turn (`call_agent`,
 * `search_knowledge_base`) would read an empty store, fall back to an
 * ephemeral scope and lose the turn's agent. The contents are still per call
 * stack.
 *
 * A call made with no scope at all gets an ephemeral one from the stage. Its
 * policy is the global one, raised by the org in tenant context; it is never
 * looser than a scoped call's, because nothing a scope carries loosens
 * anything: an agent's mode and an org's minimum only tighten (t-1010).
 *
 * @see .context/privacy/llm-privacy-layer.md — *How a call flows*
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { logger } from '@/lib/logging';
import {
  SENSITIVITY_GROUPS,
  type EntityType,
  type KnownValue,
  type PrivacyMode,
  type SensitivityCategory,
  type SensitivityGroup,
  type TokenSession,
} from '@/lib/privacy/adapters/types';
import { modeStrictness } from '@/lib/privacy/adapters/policy';
import {
  CONFIDENTIAL_DECISIONS,
  type ConfidentialDecision,
  type PrivacySummary,
} from '@/types/orchestration';
import type { ScopePrivacySettings } from '@/lib/orchestration/privacy/scope-settings';

/** What the stage found across the calls made in one scope. Counts only, never values. */
export interface PrivacyTally {
  /** Chat calls the stage scanned. */
  calls: number;
  /** Detections in chat calls, by entity type. */
  counts: Record<EntityType, number>;
  /** Embedding calls the stage scanned. They are counted, never altered. */
  embeddingCalls: number;
  /** Detections in embedding inputs, by entity type. */
  embeddingCounts: Record<EntityType, number>;
  /** The strictest mode any scanned call ran under. */
  mode: PrivacyMode | null;
  /**
   * A detector or classifier failed on at least one call and the call went
   * ahead without it, or an outside classifier was skipped because the org
   * has not approved it.
   */
  degraded: boolean;
  /** Ids of the adapters that failed, across the calls. */
  failedAdapters: Set<string>;
  /**
   * Ids of outside classifiers skipped because the call's org has not
   * approved them, across the calls (§128 t-1255). Not failures: the call
   * was still looked at by another classifier.
   */
  notApprovedAdapters: Set<string>;
  /** Why the stage refused calls here, if it did: `PrivacyRefusalReason` values. */
  refusals: Set<string>;
  /**
   * Placeholder-shaped text in replies that no call's session issued (a model
   * inventing `[PERSON_9]`), left visible as written. `pseudonymise` only.
   */
  unresolved: number;
  /**
   * Attachments sent as uploaded although nothing could read them (§129):
   * under `detect`, which changes nothing sent, so nothing in them was counted.
   */
  unreadableAttachments: number;
  /**
   * Attachments the agent's switch sent as uploaded under a mode that
   * protects, although nothing could read them (§129 t-1259), in upload
   * order. Their names are the reader's own uploads: kept only in the turn's
   * summary on its message, never logged.
   */
  uncheckedAttachments: UncheckedAttachment[];
  /** The ids of the files in {@link uncheckedAttachments}, so a resent call names each once. */
  uncheckedIds: Set<string>;
  /**
   * Confidential content the classifiers found in any call here, by category,
   * with the group of each (§130). Categories only: never text, never where.
   */
  sensitivity: Map<SensitivityCategory, SensitivityGroup>;
  /**
   * What the confidential-content policy did with the calls holding each
   * group's content (§130): every decision any of them got.
   */
  confidential: Map<SensitivityGroup, Set<ConfidentialDecision>>;
}

export interface PrivacyScopeInit {
  /** What the scope stands for. A detector sees it as `ctx.scopeId`. */
  scopeId: string;
  orgId?: string;
  agentId?: string;
  userId?: string;
  /** What the layer already knows belongs to the people in this call. */
  knownValues?: readonly KnownValue[];
  /**
   * Nothing reads this scope's counts: it exists to carry who the calls are
   * for (an agent's reply embedding, t-1010). The stage then treats it like a
   * call with no scope for the scan it would skip there: a call the scan
   * cannot change is not scanned for nothing, nor sent to an external
   * detector for nothing.
   */
  recordsNowhere?: boolean;
  /**
   * What this scope's calls send is the operator's own content (knowledge
   * being ingested), not what a user wrote: not classified for confidential
   * content (§130). See {@link operatorContentScope}.
   */
  operatorContent?: boolean;
  /**
   * Loads more known values (the user's own name and email, say), once per
   * scope and only when a call is actually scanned, so mode `off` costs
   * nothing. A loader that fails leaves just `knownValues`: tier B then finds
   * less, and tiers A and C still run.
   */
  loadKnownValues?: () => Promise<readonly KnownValue[]>;
}

/**
 * A scope. The fields other than `tally` and `parent` can be filled in by
 * whoever entered it, once it knows them (a chat turn learns its conversation
 * after it has entered the scope); see {@link bindPrivacyScope}.
 */
export interface PrivacyScope {
  scopeId: string;
  orgId?: string;
  agentId?: string;
  userId?: string;
  knownValues: readonly KnownValue[];
  loadKnownValues?: () => Promise<readonly KnownValue[]>;
  /** See {@link PrivacyScopeInit.recordsNowhere}. */
  recordsNowhere?: boolean;
  /** See {@link PrivacyScopeInit.operatorContent}. */
  operatorContent?: boolean;
  /** The loader's result, once asked for. Shared with child scopes. */
  loaded?: Promise<readonly KnownValue[]>;
  /**
   * The token session every masked call in this scope uses (§127, t-992),
   * created on the first. In memory only, and gone with the scope: never
   * stored, never shared with a child scope. One session per scope keeps a
   * value's placeholder the same across a turn's tool loop even when a later
   * call detects a value an earlier one missed, so reasoning blocks replayed
   * from an earlier call still point at the right value.
   */
  tokenSession?: TokenSession;
  /**
   * The agent's and the org's privacy settings, read once for this scope by
   * `scopePrivacySettings()` (t-1010), for the org and agent named in `key`.
   * In memory only, gone with the scope, and not shared with a child: a child
   * may run a different agent.
   */
  scopeSettings?: { key: string; value: Promise<ScopePrivacySettings> };
  readonly tally: PrivacyTally;
  /** The scope this one sits inside. What is recorded here is recorded there too. */
  readonly parent?: PrivacyScope;
}

function emptyTally(): PrivacyTally {
  return {
    calls: 0,
    counts: {},
    embeddingCalls: 0,
    embeddingCounts: {},
    mode: null,
    degraded: false,
    failedAdapters: new Set(),
    notApprovedAdapters: new Set(),
    refusals: new Set(),
    unresolved: 0,
    unreadableAttachments: 0,
    uncheckedAttachments: [],
    uncheckedIds: new Set(),
    sensitivity: new Map(),
    confidential: new Map(),
  };
}

function frozenValues(values: readonly KnownValue[]): readonly KnownValue[] {
  return Object.freeze(values.map((v) => Object.freeze({ ...v })));
}

/** A new scope, with an empty tally. Known values are copied and frozen. */
export function createPrivacyScope(init: PrivacyScopeInit, parent?: PrivacyScope): PrivacyScope {
  return {
    scopeId: init.scopeId,
    ...(init.orgId !== undefined ? { orgId: init.orgId } : {}),
    ...(init.agentId !== undefined ? { agentId: init.agentId } : {}),
    ...(init.userId !== undefined ? { userId: init.userId } : {}),
    knownValues: frozenValues(init.knownValues ?? []),
    ...(init.loadKnownValues ? { loadKnownValues: init.loadKnownValues } : {}),
    ...(init.recordsNowhere ? { recordsNowhere: true } : {}),
    ...(init.operatorContent ? { operatorContent: true } : {}),
    tally: emptyTally(),
    ...(parent ? { parent } : {}),
  };
}

/** Fill in what the code that entered `scope` has since learned. */
export function bindPrivacyScope(
  scope: PrivacyScope,
  fields: Partial<Pick<PrivacyScopeInit, 'scopeId' | 'orgId' | 'agentId' | 'userId'>>
): void {
  if (fields.scopeId !== undefined) scope.scopeId = fields.scopeId;
  if (fields.orgId !== undefined) scope.orgId = fields.orgId;
  if (fields.agentId !== undefined) scope.agentId = fields.agentId;
  if (fields.userId !== undefined) scope.userId = fields.userId;
}

/**
 * A scope inside `parent` with its own tally, for one part of the work (a
 * workflow step). It takes `parent`'s fields as they are now, and shares its
 * known-value loader. What it records is recorded in `parent` as well.
 */
export function childPrivacyScope(parent: PrivacyScope, scopeId: string): PrivacyScope {
  return createPrivacyScope(
    {
      scopeId,
      ...(parent.orgId !== undefined ? { orgId: parent.orgId } : {}),
      ...(parent.agentId !== undefined ? { agentId: parent.agentId } : {}),
      ...(parent.userId !== undefined ? { userId: parent.userId } : {}),
      knownValues: parent.knownValues,
    },
    parent
  );
}

/**
 * A scope for one named agent's run (t-1010): a workflow `agent_call` or
 * `chat_turn` step, or an orchestrator's delegation. Inside the current scope
 * when there is one, so what its calls find is recorded there too; its own
 * when there is not. Its own object rather than the current one bound to the
 * agent, because an orchestrator runs delegations to different agents at once
 * on one step's scope, and binding would let one agent's calls run under
 * another's settings.
 */
export function agentPrivacyScope(
  agentId: string,
  // `null`, not `undefined`, for "no parent": an explicit `undefined` takes
  // the default, the current scope.
  parent: PrivacyScope | null = currentPrivacyScope() ?? null
): PrivacyScope {
  const scope = parent
    ? childPrivacyScope(parent, `${parent.scopeId}:agent:${agentId}`)
    : createPrivacyScope({ scopeId: `agent:${agentId}` });
  bindPrivacyScope(scope, { agentId });
  return scope;
}

/**
 * A scope for calls that send the operator's own content: knowledge being
 * chunked and embedded (§130). Inside the current scope when there is one, so
 * its agent's and org's privacy settings still apply and what it counts is
 * recorded there; one that records nowhere when there is not, as an unscoped
 * call's would. Its calls are not classified for confidential content: the
 * policies are about what users write, and an HR handbook would otherwise
 * fail to upload under a strict policy for saying "redundancies".
 */
export function operatorContentScope(scopeId: string): PrivacyScope {
  const parent = currentPrivacyScope();
  const scope = parent
    ? childPrivacyScope(parent, `${parent.scopeId}:${scopeId}`)
    : createPrivacyScope({ scopeId, recordsNowhere: true });
  scope.operatorContent = true;
  return scope;
}

/**
 * Every known value for `scope`: its own, plus its loader's (or its
 * parent's), loaded once. Never rejects.
 */
export async function knownValuesOf(scope: PrivacyScope): Promise<readonly KnownValue[]> {
  let owner: PrivacyScope | undefined = scope;
  while (owner && !owner.loadKnownValues) owner = owner.parent;
  const loader = owner?.loadKnownValues;
  if (!owner || !loader) return scope.knownValues;
  // `.then(loader)` so a loader that throws synchronously is caught too.
  owner.loaded ??= Promise.resolve()
    .then(loader)
    .then(frozenValues, (err: unknown): readonly KnownValue[] => {
      // Tier B finds less without them; say so, with no value in the line.
      logger.warn('privacy-scope: known values could not be loaded', {
        scopeId: owner.scopeId,
        errorName: err instanceof Error ? err.name : typeof err,
      });
      return [];
    });
  const loaded = await owner.loaded;
  return loaded.length === 0 ? scope.knownValues : [...scope.knownValues, ...loaded];
}

const globalForPrivacyScope = globalThis as unknown as {
  sunrisePrivacyScope?: AsyncLocalStorage<PrivacyScope>;
};
const privacyScopeStore = (globalForPrivacyScope.sunrisePrivacyScope ??=
  new AsyncLocalStorage<PrivacyScope>());

/** The scope the current call stack runs in, if any. */
export function currentPrivacyScope(): PrivacyScope | undefined {
  return privacyScopeStore.getStore();
}

/**
 * Run `fn` outside any privacy scope, for fire-and-forget work a turn starts
 * but does not wait for (embedding its messages for search). Its calls would
 * otherwise land in the turn's tally at a time nobody controls, before or
 * after the turn writes its counts, so the same turn could record different
 * numbers. Only the privacy store is left; the tenant context and the
 * paid-call hold carry on.
 */
export function outsidePrivacyScope<T>(fn: () => T): T {
  return privacyScopeStore.exit(fn);
}

/** Run `fn` with `scope` as the privacy scope for everything it does. */
export function runInPrivacyScope<T>(scope: PrivacyScope, fn: () => T): T {
  return privacyScopeStore.run(scope, fn);
}

/**
 * Drive `inner` with `scope` as the privacy scope: each `next()` runs inside
 * the store, so whatever the generator starts between yields carries it. The
 * shape of `withPaidCallHold` (`lib/orchestration/llm/spend-caps.ts`).
 */
export async function* withPrivacyScope<T, R>(
  scope: PrivacyScope,
  inner: AsyncGenerator<T, R, unknown>
): AsyncGenerator<T, R, unknown> {
  try {
    while (true) {
      const result = await privacyScopeStore.run(scope, () => inner.next());
      if (result.done) return result.value;
      yield result.value;
    }
  } finally {
    // As `yield*` would: let the inner's own finally run when the consumer
    // stops early. A no-op on a generator that has already finished.
    await privacyScopeStore.run(scope, () => inner.return(undefined as R));
  }
}

/** What one scanned call adds to a tally. */
export interface PrivacyCallRecord {
  kind: 'chat' | 'embedding';
  mode: PrivacyMode;
  counts: Readonly<Record<EntityType, number>>;
  degraded: boolean;
  failedAdapters: readonly string[];
  /**
   * Files this call carried unchecked, by the agent's switch (§129 t-1259).
   * Recorded here, as the call is let through, not when the turn prepared
   * them, so a turn that never sent one does not name it. Each file once,
   * however many calls carried it.
   */
  unchecked?: readonly { id: string; name: string; mediaType: string }[];
}

function addTo(tally: PrivacyTally, record: PrivacyCallRecord): void {
  for (const { id, name, mediaType } of record.unchecked ?? []) {
    if (tally.uncheckedIds.has(id)) continue;
    tally.uncheckedIds.add(id);
    tally.uncheckedAttachments.push({ name, mediaType });
  }
  const target = record.kind === 'chat' ? tally.counts : tally.embeddingCounts;
  if (record.kind === 'chat') tally.calls++;
  else tally.embeddingCalls++;
  for (const [type, n] of Object.entries(record.counts)) target[type] = (target[type] ?? 0) + n;
  raiseMode(tally, record.mode);
  if (record.degraded) tally.degraded = true;
  for (const id of record.failedAdapters) tally.failedAdapters.add(id);
}

/** Add one call's result to `scope` and every scope it sits inside. */
export function recordPrivacyCall(scope: PrivacyScope, record: PrivacyCallRecord): void {
  for (let s: PrivacyScope | undefined = scope; s; s = s.parent) addTo(s.tally, record);
}

function raiseMode(tally: PrivacyTally, mode: PrivacyMode): void {
  if (tally.mode === null || modeStrictness(mode) > modeStrictness(tally.mode)) {
    tally.mode = mode;
  }
}

/**
 * Record that the stage refused a call here, and why, in `scope` and every
 * scope it sits inside: the trace shows the admin the reason. The reason is a
 * `PrivacyRefusalReason`; never request text.
 */
export function recordPrivacyRefusal(scope: PrivacyScope, mode: PrivacyMode, reason: string): void {
  for (let s: PrivacyScope | undefined = scope; s; s = s.parent) {
    raiseMode(s.tally, mode);
    s.tally.refusals.add(reason);
  }
}

/** What one call's classification adds to a tally (§130). */
export interface PrivacySensitivityRecord {
  /** The policy's mode for the call, which may be `off`: classifying runs in every mode. */
  mode: PrivacyMode;
  categories: readonly { category: SensitivityCategory; group: SensitivityGroup }[];
  /** Classifiers that failed. The call is marked degraded, as for a detector. */
  failedAdapters: readonly string[];
  /**
   * Outside classifiers skipped because the call's org has not approved them
   * (§128 t-1255). The call is marked degraded; they are not failures.
   */
  notApprovedAdapters?: readonly string[];
}

/** Add what a call's classification found to `scope` and every scope it sits inside. */
export function recordPrivacySensitivity(
  scope: PrivacyScope,
  record: PrivacySensitivityRecord
): void {
  for (let s: PrivacyScope | undefined = scope; s; s = s.parent) {
    raiseMode(s.tally, record.mode);
    for (const { category, group } of record.categories) s.tally.sensitivity.set(category, group);
    if (record.failedAdapters.length > 0) s.tally.degraded = true;
    for (const id of record.failedAdapters) s.tally.failedAdapters.add(id);
    const skipped = record.notApprovedAdapters ?? [];
    if (skipped.length > 0) s.tally.degraded = true;
    for (const id of skipped) s.tally.notApprovedAdapters.add(id);
  }
}

/**
 * Record what the confidential-content policy did with a call (§130), per
 * group found, in `scope` and every scope it sits inside. A scope keeps every
 * decision its calls got: a turn whose chat call was sent and whose
 * embedding was refused reads both, rather than claim the content was never
 * sent.
 */
export function recordConfidentialDecision(
  scope: PrivacyScope,
  decisions: Partial<Record<SensitivityGroup, ConfidentialDecision>>
): void {
  for (let s: PrivacyScope | undefined = scope; s; s = s.parent) {
    for (const group of SENSITIVITY_GROUPS) {
      const decision = decisions[group];
      if (decision === undefined) continue;
      const decided = s.tally.confidential.get(group) ?? new Set<ConfidentialDecision>();
      decided.add(decision);
      s.tally.confidential.set(group, decided);
    }
  }
}

/**
 * What a turn's attachment preparation found (§129), into this scope and
 * every scope above it: the PII found in text read from an attachment that
 * goes as the file (a PDF under `detect`), counted with what the calls found
 * in text, by type; and how many attachments went as uploaded although
 * nothing could read them. Text read from an attachment that goes as a
 * `text` part is not recorded here: the stage counts it on every call that
 * carries it, as any text.
 *
 * Records the mode, so a turn whose only finding was in an attachment still
 * has a privacy record. The files the agent's switch sends unchecked
 * (t-1259) are not recorded here but by the stage, on a call it lets through
 * ({@link PrivacyCallRecord.unchecked}).
 */
export interface PrivacyAttachmentRecord {
  mode: PrivacyMode;
  counts: Readonly<Record<EntityType, number>>;
  unreadable: number;
  /** Detectors that failed on an attachment's text. */
  failedAdapters: readonly string[];
}

/** A file sent unchecked (§129 t-1259): the reader's own file name, and its media type. */
export interface UncheckedAttachment {
  name: string;
  mediaType: string;
}

export function recordPrivacyAttachments(
  scope: PrivacyScope,
  record: PrivacyAttachmentRecord
): void {
  for (let s: PrivacyScope | undefined = scope; s; s = s.parent) {
    raiseMode(s.tally, record.mode);
    for (const [type, n] of Object.entries(record.counts)) {
      s.tally.counts[type] = (s.tally.counts[type] ?? 0) + n;
    }
    s.tally.unreadableAttachments += record.unreadable;
    if (record.failedAdapters.length > 0) s.tally.degraded = true;
    for (const id of record.failedAdapters) s.tally.failedAdapters.add(id);
  }
}

/** Record placeholders a reply wrote that no session issued, left visible. */
export function recordPrivacyUnresolved(scope: PrivacyScope, unresolved: number): void {
  if (unresolved <= 0) return;
  for (let s: PrivacyScope | undefined = scope; s; s = s.parent) s.tally.unresolved += unresolved;
}

/** The tally's confidential categories by group, each sorted; `undefined` when there are none. */
function sensitivityByGroup(t: PrivacyTally): PrivacySummary['sensitivity'] {
  if (t.sensitivity.size === 0) return undefined;
  const byGroup: Partial<Record<SensitivityGroup, string[]>> = {};
  for (const [category, group] of t.sensitivity) (byGroup[group] ??= []).push(category);
  for (const list of Object.values(byGroup)) list.sort();
  return byGroup;
}

/**
 * What a scope's tally looks like in message or execution metadata, or
 * `undefined` when the stage neither scanned a call in it (mode `off`, or
 * only local providers) nor classified one as confidential. Counts, category
 * names and adapter ids only.
 */
export function privacySummary(scope: PrivacyScope): PrivacySummary | undefined {
  const t = scope.tally;
  if (t.mode === null) return undefined;
  const sensitivity = sensitivityByGroup(t);
  return {
    mode: t.mode,
    calls: t.calls,
    counts: { ...t.counts },
    embeddingCalls: t.embeddingCalls,
    embeddingCounts: { ...t.embeddingCounts },
    ...(t.degraded ? { degraded: true } : {}),
    ...(t.failedAdapters.size > 0 ? { failedAdapters: [...t.failedAdapters].sort() } : {}),
    ...(t.notApprovedAdapters.size > 0
      ? { notApprovedAdapters: [...t.notApprovedAdapters].sort() }
      : {}),
    ...(t.refusals.size > 0 ? { refused: [...t.refusals].sort() } : {}),
    ...(t.unresolved > 0 ? { unresolved: t.unresolved } : {}),
    ...(t.unreadableAttachments > 0 ? { unreadableAttachments: t.unreadableAttachments } : {}),
    ...(t.uncheckedAttachments.length > 0
      ? { uncheckedAttachments: t.uncheckedAttachments.map((f) => ({ ...f })) }
      : {}),
    ...(sensitivity ? { sensitivity } : {}),
    ...(t.confidential.size > 0
      ? {
          confidential: Object.fromEntries(
            [...t.confidential].map(([group, decided]) => [
              group,
              CONFIDENTIAL_DECISIONS.filter((d) => decided.has(d)),
            ])
          ),
        }
      : {}),
  };
}
