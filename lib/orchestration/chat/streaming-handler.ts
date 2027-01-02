/**
 * Streaming chat handler
 *
 * Platform-agnostic runtime that wires together the LLM provider
 * abstraction, the capability dispatcher, and conversation
 * persistence. Returns an `AsyncIterable<ChatEvent>` — SSE framing
 * happens in the API route layer (Session 3.3), never here.
 *
 * Responsibilities:
 * - Resolve and budget-check the agent.
 * - Load or create an `AiConversation`, hydrate message history.
 * - Build the LLM message array (system + optional locked context +
 *   truncated history + new user turn).
 * - Stream from the provider, emitting `content` events.
 * - When the model calls a tool: pause, dispatch, emit
 *   `capability_result`, persist the result, and either short-circuit
 *   (`skipFollowup`) or loop back into the LLM for a follow-up turn.
 * - Persist every message, log one `CostOperation.CHAT` row per LLM
 *   turn, and never let an exception escape the iterator — any error
 *   is surfaced as a final `{ type: 'error' }` event.
 */

import { Prisma } from '@prisma/client';
import type { AiAgent, AiAgentProfile, AiConversation, AiMessage } from '@/types/prisma';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { keepRunningAfterResponse } from '@/lib/api/after-response';
import { recordFailure } from '@/lib/errors/failure';
import type {
  ChatEvent,
  Citation,
  InputBreakdown,
  MessageMetadata,
  MessageProvenance,
  PendingApproval,
  PrivacySummary,
  SideEffectModelUsage,
  ToolCallTrace,
} from '@/types/orchestration';
import { CostOperation } from '@/types/orchestration';
import type {
  ContentPart,
  LlmFinishReason,
  LlmMessage,
  LlmReasoningBlock,
  LlmToolCall,
  LlmToolChoice,
  LlmToolDefinition,
  LlmUsage,
} from '@/lib/orchestration/llm/types';
import { getBreaker } from '@/lib/orchestration/llm/circuit-breaker';
import { narrowReasoningEffort } from '@/lib/orchestration/llm/model-heuristics';
import { modelParamOptions, spendWebSearches } from '@/lib/orchestration/llm/model-params';
import { getModel } from '@/lib/orchestration/llm/model-registry';
import {
  assertModelSupportsAttachments,
  getProviderWithFallbacks,
  getProviderIfBreakerClosed,
  isLocalProvider,
  providerUsesOrgOwnKey,
  usesOrgOwnKey,
  type AttachmentCapability,
} from '@/lib/orchestration/llm/provider-manager';
import { fallbackCallContext } from '@/lib/orchestration/llm/provider-eligibility';
import { resolveAgentProviderAndModel } from '@/lib/orchestration/llm/agent-resolver';
import {
  admitCurrentWork,
  balanceShortfall,
  newWorkAdmission,
  prepaidCharging,
  withWorkAdmission,
} from '@/lib/billing/balance/gate';
import { orgIdForCall } from '@/lib/tenancy/context';
import {
  keepFlaggedGroups,
  readFlaggedGroups,
  routeConfidentialTurn,
  type ConfidentialRoute,
} from '@/lib/orchestration/llm/confidential-route';
import { resolveEffectivePrompt } from '@/lib/orchestration/agents/resolve-effective-prompt';
import { touchAgentLastActive } from '@/lib/orchestration/agents/touch-last-active';
import {
  isRequestFault,
  PRIVACY_BLOCKED,
  PRIVACY_CONFIDENTIAL,
  ProviderError,
  SPEND_CAP_CODES,
  type LlmProvider,
} from '@/lib/orchestration/llm/provider';
import {
  SpendCapExceededError,
  spendCapRefusal,
  withPaidCallHold,
  type PaidCallHold,
  type SpendCap,
} from '@/lib/orchestration/llm/spend-caps';
import {
  calculateCost,
  checkBudget,
  logCost,
  type BudgetStatus,
} from '@/lib/orchestration/llm/cost-tracker';
import { resolveMaxCostPerTurn } from '@/lib/orchestration/llm/cost-caps';
import { withAgentBudgetLock } from '@/lib/orchestration/llm/budget-mutex';
import { dispatchWebhookEvent } from '@/lib/orchestration/webhooks/dispatcher';
import { resolveUserDisplayName } from '@/lib/orchestration/webhooks/payload-context';
import { getOrchestrationSettings } from '@/lib/orchestration/settings';
import { scanForInjection } from '@/lib/orchestration/chat/input-guard';
import { scanCitations, scanOutput } from '@/lib/orchestration/chat/output-guard';
import { capabilityDispatcher } from '@/lib/orchestration/capabilities/dispatcher';
import type { CapabilityResult } from '@/lib/orchestration/capabilities/types';
import { redactedString } from '@/lib/security/redact';
import { extractCitations } from '@/lib/orchestration/chat/citations';
import {
  fitToolCallTraces,
  providerToolTraces,
} from '@/lib/orchestration/chat/provider-tool-traces';
import type { ProvenanceItem } from '@/lib/orchestration/provenance/types';
import {
  executionTraceSchema,
  MAX_PROVENANCE_CAPABILITY_CALLS,
} from '@/lib/validations/orchestration';
import {
  getCapabilityDefinitions,
  registerBuiltInCapabilities,
} from '@/lib/orchestration/capabilities/registry';
import { buildContext, invalidateContext } from '@/lib/orchestration/chat/context-builder';
import {
  collectGuardFloors,
  applyGuardFloor,
  type GuardFloors,
} from '@/lib/orchestration/chat/guard-floor';
import { narrowOfferedTools } from '@/lib/orchestration/chat/tool-narrowing';
import { emitGuardEvent, type GuardEventContext } from '@/lib/orchestration/chat/guard-events';
import { platformSlugWhere } from '@/lib/orchestration/agents/platform-agent-guard';
import {
  LATEST_AGENT_VERSION_ID_INCLUDE,
  readAgentConsistently,
} from '@/lib/orchestration/agents/agent-versioning';
import {
  buildMessagesAndBreakdown,
  isLeftOutOfHistory,
} from '@/lib/orchestration/chat/message-builder';
import { attachmentPolicyFor, PrivacyRefusedError } from '@/lib/orchestration/llm/privacy-stage';
import {
  ATTACHMENT_UNREADABLE,
  prepareAttachments,
  unreadableMessage,
} from '@/lib/orchestration/privacy/attachments';
import {
  placePrivacyRefusal,
  privacyRefusalKind,
  type BuiltChatRequest,
  type PrivacyRefusalKind,
  type PlacedPrivacyRefusal,
  type SentMemory,
} from '@/lib/orchestration/chat/privacy-refusal';
import { isJsonObject } from '@/lib/privacy/config-recipients';
import { SENSITIVITY_GROUPS, type SensitivityGroup } from '@/lib/privacy/adapters/types';
import { estimateTokens } from '@/lib/orchestration/chat/token-estimator';
import {
  countOpenAiToolDefinitionTokens,
  isOpenAiModel,
} from '@/lib/orchestration/chat/openai-token-counter';
import { getUserFacingError, type ChatErrorWords } from '@/lib/orchestration/chat/error-messages';
import { englishOnlyTranslator } from '@/lib/i18n/english-only';
import { queueMessageEmbedding } from '@/lib/orchestration/chat/message-embedder';
import { emitHookEvent } from '@/lib/orchestration/hooks/registry';
import {
  summarizeMessages,
  isPlaceholderSummary,
  clipForSummary,
  countWithinChunkBudget,
  splitGapNote,
  withGapNote,
} from '@/lib/orchestration/chat/summarizer';
import { randomUUID } from 'node:crypto';
import { isEmbedUserId, userIdForUserRef } from '@/lib/embed/auth';
import { userKnownValues } from '@/lib/orchestration/privacy/known-values';
import {
  bindPrivacyScope,
  createPrivacyScope,
  currentPrivacyScope,
  privacySummary,
  withPrivacyScope,
  type PrivacyScope,
} from '@/lib/orchestration/privacy/scope';
import { hintScope } from '@/lib/orchestration/scope';
import {
  GEN_AI_OPERATION_NAME,
  GEN_AI_REQUEST_MODEL,
  GEN_AI_REQUEST_TEMPERATURE,
  GEN_AI_RESPONSE_MODEL,
  GEN_AI_SYSTEM,
  GEN_AI_USAGE_INPUT_TOKENS,
  GEN_AI_USAGE_OUTPUT_TOKENS,
  GEN_AI_USAGE_TOTAL_TOKENS,
  SPAN_CHAT_TURN,
  SPAN_LLM_CALL,
  SUNRISE_AGENT_ID,
  SUNRISE_AGENT_SLUG,
  SUNRISE_CONVERSATION_ID,
  SUNRISE_PROVIDER_FAILOVER_FROM,
  SUNRISE_PROVIDER_FAILOVER_TO,
  SUNRISE_TOOL_ITERATION,
  SUNRISE_USER_ID,
  recordSpanException,
  setSpanAttributes,
  setSpanStatus,
  withSpanGenerator,
  type Span,
} from '@/lib/orchestration/tracing';
import {
  MAX_HISTORY_MESSAGES,
  HISTORY_LOAD_LIMIT,
  SUMMARY_CATCHUP_MESSAGES,
  SUMMARY_MAX_CALLS_PER_TURN,
  SUMMARY_LOOKAHEAD_MESSAGES,
  MAX_TOOL_ITERATIONS,
  type ChatRequest,
  type ChatStream,
} from '@/lib/orchestration/chat/types';

/** Maximum time (ms) a single tool dispatch can run before being timed out. */
const TOOL_DISPATCH_TIMEOUT_MS = 30_000;

/** Slug of the built-in knowledge-search capability (forced by knowledgeRetrievalMode). */
const SEARCH_KNOWLEDGE_SLUG = 'search_knowledge_base';

/**
 * Whole-word, case-insensitive test for the agent's `knowledgeTriggerKeywords`
 * against the incoming user message. Used by `knowledgeRetrievalMode = 'keywords'`
 * to decide whether to force a knowledge-base search this turn. Substring matching
 * is deliberately avoided so "art" does not fire on "start"; regex-special
 * characters in a keyword are escaped so phrases are matched literally.
 */
function matchesKnowledgeTrigger(message: string, keywords: string[]): boolean {
  if (!message || keywords.length === 0) return false;
  return keywords.some((kw) => {
    const term = kw.trim();
    if (!term) return false;
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${escaped}\\b`, 'i').test(message);
  });
}

/** Race a promise against a timeout. Returns the timeout error shape on expiry. */
async function withToolTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number = TOOL_DISPATCH_TIMEOUT_MS,
  toolName: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Tool '${toolName}' timed out after ${timeoutMs}ms`)),
      timeoutMs
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

/**
 * Build a {@link ToolCallTrace} from a dispatch outcome. Keeps the
 * per-tool admin diagnostic shape consistent across the single-tool and
 * parallel-tool branches of the loop.
 *
 * `resultPreview` is truncated to ~480 chars so the persisted metadata
 * column stays well below the Prisma row-size budget even after a many-
 * tool turn. The full result is still available on the tool-role
 * message's `metadata.result` for any caller that needs it.
 */
function buildToolCallTrace(
  slug: string,
  args: unknown,
  result: unknown,
  latencyMs: number
): ToolCallTrace {
  const success =
    typeof result === 'object' && result !== null && 'success' in result
      ? result.success === true
      : false;
  const errorObj =
    typeof result === 'object' &&
    result !== null &&
    'error' in result &&
    typeof result.error === 'object' &&
    result.error !== null
      ? (result as { error: { code?: unknown } }).error
      : null;
  const errorCode = typeof errorObj?.code === 'string' ? errorObj.code : undefined;

  // Route args + resultPreview through the capability's redactor so the
  // persisted audit row never carries raw PII. Capabilities that don't
  // override `redactProvenance` get the default passthrough behavior;
  // PII-handling capabilities mask domain-specific fields. See
  // `lib/security/redact.ts` + `.context/security/pii-redaction.md`.
  const handler = capabilityDispatcher.getHandler(slug);
  const redacted = handler
    ? handler.redactProvenance(args, result as CapabilityResult<unknown>)
    : { args, resultPreview: defaultResultPreview(result) };

  const resultPreview =
    typeof redacted.resultPreview === 'string' && redacted.resultPreview.length > 0
      ? redacted.resultPreview
      : undefined;

  const sideEffectModel = extractSideEffectModel(result);

  return {
    slug,
    arguments: redacted.args,
    latencyMs,
    success,
    ...(errorCode ? { errorCode } : {}),
    ...(resultPreview ? { resultPreview } : {}),
    ...(sideEffectModel ? { sideEffectModel } : {}),
  };
}

/**
 * Fallback preview formatter used when no capability handler is
 * registered (e.g. dynamic capabilities loaded from the DB without a
 * matching in-memory class). Mirrors the historical 480-char cap from
 * before the redactor hook landed so the row size stays bounded.
 */
function defaultResultPreview(result: unknown): string {
  try {
    const json = JSON.stringify(result);
    if (!json) return '';
    return json.length > 480 ? `${json.slice(0, 477)}...` : json;
  } catch {
    return '';
  }
}

/**
 * The copy of a tool result the conversation keeps: what the capability's
 * `storedResult()` returns (t-1265). Used for every tool-row persist and every
 * `capability_result` evaluation-log write. The model's tool message, the
 * `capability_result` event and the trace keep the full result.
 *
 * No handler (a name the agent never bound, or a DB-only capability) → the
 * result unchanged, as before. A hook that throws, or returns a value that does
 * not serialise to JSON → a placeholder carrying the
 * success flag and no data, never the full result: the capability declared a
 * stored form because the full one must not be kept.
 */
function storedToolResult(slug: string, args: unknown, result: unknown): unknown {
  const handler = capabilityDispatcher.getHandler(slug);
  if (!handler) return result;
  try {
    const stored = handler.storedResult(args, result as CapabilityResult<unknown>);
    // Every persist site stringifies the stored copy. A hook that returns
    // `undefined`, a BigInt or a circular value would fail there, outside
    // this guard, and end the turn — so prove it serialises here and keep
    // the JSON round-trip, which is what the row will hold anyway.
    const json: unknown = JSON.stringify(stored);
    if (typeof json !== 'string') {
      throw new Error('storedResult returned a value that does not serialise to JSON');
    }
    return JSON.parse(json) as unknown;
  } catch (err) {
    logger.error('storedResult failed — storing a placeholder instead of the result', {
      capabilitySlug: slug,
      error: err instanceof Error ? err.message : String(err),
    });
    const success =
      typeof result === 'object' && result !== null && 'success' in result
        ? result.success === true
        : false;
    return { success, data: redactedString('stored-result-failed') };
  }
}

/**
 * Capabilities that invoke a secondary model (currently
 * `search_knowledge_base`, which embeds the query) attach a
 * `SideEffectModelUsage` shape to `CapabilityResult.metadata` so the
 * chat handler can roll the spend into the turn summary without
 * knowing the slug. Structurally validated here so a malformed entry
 * is dropped instead of corrupting the assistant metadata column.
 */
function extractSideEffectModel(result: unknown): SideEffectModelUsage | undefined {
  if (typeof result !== 'object' || result === null) return undefined;
  const meta = (result as { metadata?: unknown }).metadata;
  if (typeof meta !== 'object' || meta === null) return undefined;
  const raw = (meta as { sideEffectModel?: unknown }).sideEffectModel;
  if (typeof raw !== 'object' || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r['model'] !== 'string') return undefined;
  if (r['kind'] !== 'embedding' && r['kind'] !== 'summarizer') return undefined;
  const out: SideEffectModelUsage = {
    kind: r['kind'],
    model: r['model'],
  };
  if (typeof r['provider'] === 'string') out.provider = r['provider'];
  if (typeof r['callCount'] === 'number') out.callCount = r['callCount'];
  if (typeof r['inputTokens'] === 'number') out.inputTokens = r['inputTokens'];
  if (typeof r['outputTokens'] === 'number') out.outputTokens = r['outputTokens'];
  if (typeof r['costUsd'] === 'number') out.costUsd = r['costUsd'];
  return out;
}

/** Narrow error class caught by the outer try and surfaced as an error event. */
export class ChatError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'ChatError';
  }
}

/**
 * Agent row plus its (optional) inheritance profile. The chat loader
 * eagerly includes the profile so the system-prompt resolver doesn't
 * incur a second round-trip per turn.
 */
type AgentWithProfile = AiAgent & {
  profile: AiAgentProfile | null;
  /** Latest `AiAgentVersion` only — the pin stamped on assistant messages. */
  versions: Array<{ id: string }>;
};

/** Where the stored summary's pin sits in the conversation's total order. */
interface HistoryPin {
  id: string;
  createdAt: Date;
}

/**
 * `where` for the rows strictly after `pin` in the conversation's total order
 * (`createdAt`, then `id`). One definition, shared by the read from the pin and
 * the count of what a newest-rows read did not reach, so the two cannot
 * disagree about which rows follow it.
 */
function rowsAfterPin(pin: HistoryPin) {
  return {
    OR: [{ createdAt: { gt: pin.createdAt } }, { createdAt: pin.createdAt, id: { gt: pin.id } }],
  };
}

/**
 * What a turn built its first call from, the summary pin it read (t-1017), and
 * the agent whose memories it sent (t-1018).
 */
type BuiltTurnRequest = BuiltChatRequest & { summaryPin: string | null; agentId: string };

/** What a read from the pin returns. */
interface HistoryFromPin {
  rows: AiMessage[];
  /** More than the load limit follow the pin; `rows` is the oldest of them. */
  overflow: boolean;
  /** The last row fetched, error markers included — what to advance a pin past. */
  lastFetched: HistoryPin | null;
}

/** What a newest-rows read returns. */
interface NewestHistory {
  rows: AiMessage[];
  /** An upper bound on the rows older than `rows` that nothing describes. */
  omitted: number;
}

interface PersistMessageParams {
  conversationId: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  capabilitySlug?: string;
  toolCallId?: string;
  metadata?: MessageMetadata;
  // Provenance pins — Phase 3 populates these from the resolved agent /
  // model / workflow context at message-creation time. Phase 2 wires the
  // plumbing only.
  agentVersionId?: string;
  workflowExecutionId?: string;
  workflowVersionId?: string;
  modelId?: string;
  providerSlug?: string;
  provenance?: MessageProvenance;
}

/**
 * Who owns a conversation, as the columns that say so (#705, t-765).
 *
 * A real user owns theirs through `AiConversation.userId`, a FK to `User`. An
 * embed visitor is not a `User` (owner ruling, 2026-10-06: visitors stay out of
 * the user lists, and out of every user's export and erasure), so a visitor's
 * conversation carries no `userId` and `embedVisitorId` holds the visitor id
 * instead. Writing the visitor id into `userId` is what made a visitor's first
 * message fail at conversation-create.
 *
 * The same fragment serves as the create data and as the ownership filter on
 * load, so a visitor reaches only conversations created under their own id.
 * (The per-user cap does not apply to a visitor.) Hook events and the
 * per-turn budget webhook name their caller with it too, so a subscriber that
 * reads `userId` as a `User` never gets a visitor id, and sees the visitor as
 * the conversation row does. It also lets erasure and subject access find the
 * delivery after the conversation is gone (t-792).
 */
function conversationOwner(
  userId: string
): { userId: string } | { userId: null; embedVisitorId: string } {
  return isEmbedUserId(userId) ? { userId: null, embedVisitorId: userId } : { userId };
}

interface WriteEvaluationLogParams {
  contextType?: string;
  contextId?: string;
  /**
   * Caller's userId — used to verify the evaluation session belongs to
   * the calling user before any rows are written. Without this check a
   * malicious admin could mirror chat events into another admin's
   * evaluation session and distort their metric scores when that admin
   * later runs `/complete` or `/rescore`.
   */
  userId: string;
  eventType: 'user_input' | 'ai_response' | 'capability_call' | 'capability_result';
  content?: string;
  messageId?: string;
  capabilitySlug?: string;
  inputData?: unknown;
  outputData?: unknown;
  executionTimeMs?: number;
  tokenUsage?: { inputTokens: number; outputTokens: number; totalTokens?: number };
  metadata?: { citations?: Citation[] };
}

/** The `warning` event codes for a `warn` confidential-content policy's note (§130). */
export const CONFIDENTIAL_NOTE_CODES = {
  personal: 'confidential_personal',
  commercial: 'confidential_commercial',
} as const satisfies Record<SensitivityGroup, string>;

/** The `warning` event code for the note that a conversation moved (§130 t-1038). */
export const CONFIDENTIAL_MOVED_CODE = 'confidential_moved';

/**
 * What it says, by where it moved. Never what was found. Shown once per
 * conversation: later turns stay on the model it moved to. English-only
 * catalogue words (`englishOnly.api.chat`, #1450), so an app can reword the
 * tenant; read when the note is sent, never at import.
 */
export function confidentialMovedNote(movedTo: 'local' | 'trusted'): string {
  const t = englishOnlyTranslator('englishOnly.api.chat');
  return movedTo === 'local' ? t('confidentialMovedLocal') : t('confidentialMovedTrusted');
}

/** The catalogue's words for a chat error that names the tenant (#1450). */
const chatErrorWords: ChatErrorWords = (key) => englishOnlyTranslator('englishOnly.api.chat')(key);

/** What the note says. Never what was found: a group, and that it went to the provider. */
export const CONFIDENTIAL_NOTES: Record<SensitivityGroup, string> = {
  personal:
    'This conversation includes sensitive personal information, such as a health or HR matter. It was sent to the AI provider, as this deployment allows. Share only what the assistant needs.',
  commercial:
    'This conversation includes confidential business information, such as unannounced plans or a deal. It was sent to the AI provider, as this deployment allows. Share only what the assistant needs.',
};

/**
 * The turn's privacy counts (§127) as a metadata field, for whichever
 * assistant message ends the turn: the answer, a pause for approval, a
 * cost-cap stop or an error marker. Empty when the layer scanned no call.
 */
function privacyField(scope: PrivacyScope): { privacy?: PrivacySummary } {
  const summary = privacySummary(scope);
  return summary ? { privacy: summary } : {};
}

export class StreamingChatHandler {
  /**
   * Per-instance sequence cache for AiEvaluationLog writes. Set lazily on
   * first write for a given session, then incremented locally so we don't
   * re-query MAX(sequenceNumber) on every event in a turn. One handler
   * instance handles one chat turn, so leakage between sessions is not
   * possible — but we key on sessionId defensively.
   *
   * `denied` is set to `true` when the ownership check fails (the session
   * doesn't exist, or it belongs to a different user). When denied, every
   * subsequent `writeEvaluationLog` for the same session is a no-op for
   * the rest of the turn — without re-querying the DB on every event.
   */
  private evaluationSequence:
    | { sessionId: string; nextNumber: number; denied: false }
    | { sessionId: string; denied: true }
    | null = null;

  /**
   * Run a chat turn against the given agent, yielding ChatEvents.
   *
   * The outer `try/catch` guarantees a final `{ type: 'error' }` event
   * is yielded before any unexpected exception escapes. Consumers can
   * trust the iterator always terminates cleanly.
   */
  async *run(request: ChatRequest): ChatStream {
    // `withSpanGenerator` activates the chat.turn span as the OTEL active
    // context across yields. Inner llm.call spans (and any helper-`withSpan`
    // calls inside tool dispatch) become children of this span in OTLP
    // backends — one trace per turn, not fragmented roots. `manualStatus`
    // lets the inner manage error status without breaking the SSE consumer
    // contract (the iterator yields error events; never rejects).
    //
    // `withPaidCallHold` gives the turn its own hold on paid calls, which the
    // turn sets as soon as it finds a budget cap reached, whether it then goes
    // on (on a local model, or on the org's own key) or is refused. From then
    // the provider gate refuses every paid call the turn makes on the
    // platform's keys — tools, the summarizer and embeddings as well as the
    // main stream — and, once the agent's own cap is reached, on the org's
    // own key too.
    const hold: PaidCallHold = { cap: null };
    // `withPrivacyScope` gives every provider call the turn makes — the main
    // stream, tools, the summarizer, embeddings — the turn's privacy scope
    // (§127): its agent, its user's known values, and the tally the terminal
    // assistant message records. The conversation and agent are bound once
    // `runInner` has loaded them; no provider call is made before that.
    //
    // A turn started inside other work — a workflow step's `judge_call`, or
    // an agent another agent called — sits inside that work's scope, so its
    // calls are counted there too, on the step's trace or the outer turn's
    // message.
    const privacyScope = createPrivacyScope(
      {
        scopeId: request.conversationId
          ? `conversation:${request.conversationId}`
          : `turn:${randomUUID()}`,
        userId: request.userId,
        loadKnownValues: userKnownValues(request.userId),
      },
      currentPrivacyScope()
    );
    // The conversation the turn's `warn` note is kept on, once `runInner` has
    // loaded it, as its owner's.
    const noted: NoteTarget = { conversationId: null, movedTo: null };
    const log = turnLogger(request);
    // §144 t-1216: the turn's admission, set once its own check passes
    // (`capsEndTurn`), or the work it already runs in (a workflow step).
    yield* withWorkAdmission(
      newWorkAdmission(),
      withPaidCallHold(
        hold,
        withPrivacyScope(
          privacyScope,
          withSpanGenerator(
            SPAN_CHAT_TURN,
            {
              [GEN_AI_OPERATION_NAME]: 'chat',
              [SUNRISE_USER_ID]: request.userId,
              [SUNRISE_AGENT_SLUG]: request.agentSlug,
            },
            (chatSpan) =>
              this.withConfidentialNotes(
                this.runInner(chatSpan, request, hold, privacyScope, noted, log),
                privacyScope,
                request.userId,
                noted,
                log
              ),
            { manualStatus: true }
          )
        )
      )
    );
  }

  /**
   * Inner body of `run()` — owns agent load, conversation load, the tool
   * loop, and the catch-all error handling. Sets `chatSpan` status
   * directly via `setSpanStatus` (the helper opts out via `manualStatus`)
   * so error paths that yield `error` events instead of throwing still
   * mark the span as failed in OTLP backends. Lives behind
   * `withSpanGenerator` so the chat.turn span is active OTEL context for
   * every yield, including each `llm.call` span the tool loop opens.
   */
  private async *runInner(
    chatSpan: Span,
    request: ChatRequest,
    hold: PaidCallHold,
    privacyScope: PrivacyScope,
    noted: NoteTarget,
    log: typeof logger
  ): AsyncGenerator<ChatEvent, void, unknown> {
    let conversationId: string | null = null;
    let resolvedProviderSlug: string | null = null;
    // The latest AiAgentVersion at turn start, stamped on the turn's user and
    // assistant messages so a transcript can be traced to the agent config that
    // produced it (#811). Undefined for an agent with no version history.
    // Lives out here so the error marker, which runs outside the try, sees it.
    let agentVersionId: string | undefined;
    // The breaker key for the credential in use (§120 t-744): the slug for the
    // shared credential, slug + identity for a per-org one.
    let resolvedBreakerKey: string | null = null;
    let chatSpanError: unknown = undefined;
    // The agent and its latest budget reading, for the `budget_exceeded`
    // webhook when a spend cap ends the turn from inside the provider gate.
    let budgetNotice: { agent: BudgetNoticeAgent; budget: BudgetStatus } | null = null;
    // Every row this turn persists, so a turn the privacy layer refuses under
    // `block` can leave all of them out of later history (§127 t-1014). Out
    // here so the catch below sees them. The error marker is not one: every
    // reader leaves error markers out already (`isLeftOutOfHistory`).
    const turnRowIds: string[] = [];
    const persistTurnRow = async (params: PersistMessageParams): Promise<AiMessage> => {
      const row = await this.persistMessage(params);
      turnRowIds.push(row.id);
      return row;
    };
    // What the turn built its request from, and the summary pin it read, so a
    // refusal under `block` can tell which part held the details (t-1017).
    let builtRequest: BuiltTurnRequest | null = null;
    // How many messages the turn's own chat call carried when the privacy
    // stage refused it. Set only there: another call's location is not a
    // position in these messages.
    let refusedCallMessageCount: number | null = null;
    // Persist an error-marker assistant message so the conversation has no
    // orphaned user message with no response — the user's turn was written
    // up front, so returning without this leaves a question that reloads
    // with no answer at all. Clients detect the marker via
    // `metadata.error === true`. The catch below calls it for a thrown
    // failure; an in-try ending goes through `endWithError`, below.
    // The marker holds fixed text only, never a blocked reply.
    const persistErrorMarker = async (errorCode: string): Promise<void> => {
      if (!conversationId) return;
      try {
        await this.persistMessage({
          conversationId,
          role: 'assistant',
          content: '[An error occurred and the response could not be completed.]',
          agentVersionId,
          // Pin provider only. modelId stays null on every error marker,
          // the in-try endings' included, so all markers read alike; the
          // audit trail reads that as "model in effect at error time was
          // ambiguous (possibly mid-fallback)".
          ...(resolvedProviderSlug ? { providerSlug: resolvedProviderSlug } : {}),
          metadata: { error: true, errorCode, ...privacyField(privacyScope) },
        });
      } catch (persistErr) {
        log.warn('Failed to persist error-marker assistant message', {
          conversationId,
          error: persistErr instanceof Error ? persistErr.message : String(persistErr),
        });
      }
    };
    // Every in-try ending after the user's message is saved —
    // `yield await endWithError(code, message); return;` — so the marker is
    // saved BEFORE the error is yielded: a client that stops reading at the
    // error (the embed widget does) must still leave the row saved (t-1040).
    // Never yield `errorEvent` directly once the user's message exists.
    const endWithError = async (code: string, message: string): Promise<ChatEvent> => {
      await persistErrorMarker(code);
      return errorEvent(code, message);
    };

    try {
      registerBuiltInCapabilities();

      const agent = await this.loadAgent(request.agentSlug);
      agentVersionId = agent.versions[0]?.id;
      bindPrivacyScope(privacyScope, { agentId: agent.id });
      // Resolve provider + model once. Empty agent.provider/agent.model fall
      // back to the active provider with a key set + the system default-model
      // map; explicit values pass through unchanged.
      // `let`: a turn holding confidential content may move to the model for
      // confidential messages once its history is read (§130 t-1038, below).
      let resolvedBinding = await resolveAgentProviderAndModel(agent, 'chat');
      let resolvedModel = resolvedBinding.model;
      let resolvedFallbackProviders = resolvedBinding.fallbacks;
      setSpanAttributes(chatSpan, {
        [SUNRISE_AGENT_ID]: agent.id,
        [GEN_AI_REQUEST_MODEL]: resolvedModel,
        ...(agent.temperature !== null ? { [GEN_AI_REQUEST_TEMPERATURE]: agent.temperature } : {}),
      });

      // Per-agent mutex prevents TOCTOU race between concurrent budget reads.
      // See lib/orchestration/llm/budget-mutex.ts for accepted over-run tolerance.
      const budget = await withAgentBudgetLock(agent.id, () => checkBudget(agent.id));
      budgetNotice = { agent, budget };

      // A cap that has been reached stops paid calls, not free ones: a cap of 0
      // means "no paid calls", and a turn that can be answered without one is.
      // From here the turn holds paid calls (`hold`), and the provider gate
      // refuses each one it would make — a fallback, a failover mid-stream, a
      // tool, the summarizer. (The org and global caps are enforced at the gate
      // in any case; the agent's cap is known only here.) A call on the org's
      // own key is held by its agent's cap alone (§137).
      //
      // Whether the turn can be answered at all waits for `capsEndTurn`, once
      // confidential routing has said where it goes.
      if (!budget.withinBudget) {
        hold.cap = budgetRefusal(budget).cap;
        hold.agentCapReached = budget.agentCapExceeded === true;
      }

      // The cap that refuses a paid call to `slug` now, as the provider gate
      // answers it under the hold above, or null when the call may go: a local
      // provider is never refused, and one on the org's own key only by the
      // agent's cap, since the vendor bills the org (§137). Asked ahead of any
      // call, so quietly, and once per provider for the turn.
      // With the turn's model once it is routed, so a model the org's price
      // list cannot price is refused before anything is saved (§144 t-1224).
      const capAnswers = new Map<string, Promise<BudgetRefusalReason | null>>();
      const keyFacts = new Map<string, Promise<{ isLocal: boolean; ownKey: boolean }>>();
      const keyFactsFor = (slug: string): Promise<{ isLocal: boolean; ownKey: boolean }> => {
        let facts = keyFacts.get(slug);
        if (!facts) {
          facts = (async () => {
            const isLocal = await isLocalProvider(slug);
            return { isLocal, ownKey: !isLocal && (await providerUsesOrgOwnKey(slug)) };
          })();
          keyFacts.set(slug, facts);
        }
        return facts;
      };
      const capRefusalFor = (slug: string, model?: string): Promise<BudgetRefusalReason | null> => {
        const cacheKey = model === undefined ? slug : `${slug}\u0000${model}`;
        const known = capAnswers.get(cacheKey);
        if (known) return known;
        const answer = (async () => {
          const { isLocal, ownKey } = await keyFactsFor(slug);
          const refused = await spendCapRefusal(slug, isLocal, { ownKey, quiet: true, model });
          if (!refused) return null;
          const code = SPEND_CAP_CODES[refused.cap];
          return { code, cap: refused.cap, message: refusalText(code) };
        })();
        capAnswers.set(cacheKey, answer);
        return answer;
      };

      // Refused here, before anything is read or saved, when routing cannot
      // change the answer: the agent's provider is refused, and so would the
      // model for confidential messages be, or there is none. Otherwise the
      // turn is decided once it is routed (`capsEndTurn`).
      if (!budget.withinBudget) {
        const refusal = await capRefusalFor(resolvedBinding.providerSlug);
        if (refusal) {
          const target = (await getOrchestrationSettings()).confidentialModel ?? null;
          if (target === null || (await capRefusalFor(target.providerSlug))) {
            yield errorEvent(refusal.code, refusal.message);
            // The balance is not a budget: no budget_exceeded webhook names it (§144 t-1216).
            if (refusal.cap !== 'balance') {
              notifyBudgetExceeded({ agent, budget, cap: refusal.cap, request, conversationId });
            }
            return;
          }
        }
      }

      // Whether a reached cap ends the turn, asked once the turn is routed
      // (§137 t-1057) of the provider it is bound for: the agent's, or the
      // model for confidential messages it was moved to. Refused here, before
      // anything is saved or sent, if the gate would refuse that provider.
      //
      // Fallbacks are not asked. Chat sends whichever provider serves the turn
      // the bound model's id, which a local model or another vendor does not
      // serve: a turn let in on one would fail after its message was saved,
      // where the refusal says what happened (t-1059).
      //
      // Yields the 80% warning for a turn that goes on; returns true when the
      // turn has ended.
      const capsEndTurn = async function* (binding: {
        providerSlug: string;
        model: string;
      }): AsyncGenerator<ChatEvent, boolean> {
        const agentCapReached = budget.agentCapExceeded === true;
        if (!budget.withinBudget) {
          const refusal = await capRefusalFor(binding.providerSlug, binding.model);
          if (refusal) {
            yield errorEvent(refusal.code, refusal.message);
            if (refusal.cap !== 'balance' && refusal.cap !== 'unrated') {
              notifyBudgetExceeded({ agent, budget, cap: refusal.cap, request, conversationId });
            }
            return true;
          }
        } else if (prepaidCharging() !== null) {
          // §144 t-1216: the org's prepaid balance is a limit of its own, new
          // work only, asked of the provider the turn is bound for (a local
          // one, or one on the org's own key with no own-key fee, is never
          // held to it). The gate names the first limit reached, and refuses
          // a model the price list cannot price (t-1224).
          const refusal = await capRefusalFor(binding.providerSlug, binding.model);
          if (refusal) {
            yield errorEvent(refusal.code, refusal.message);
            if (refusal.cap !== 'balance' && refusal.cap !== 'unrated') {
              notifyBudgetExceeded({ agent, budget, cap: refusal.cap, request, conversationId });
            }
            return true;
          }
        }
        // The turn passed its check: everything it does from here is admitted
        // work, which the balance never stops part way (§144 t-1216). Only when
        // the balance itself passed: a turn let in because its provider is
        // local, or on the org's own key, is not admitted, so a paid fallback,
        // tool or workflow it starts is still held to the balance call by call.
        if (prepaidCharging() === null || (await balanceShortfall(orgIdForCall())) === null) {
          admitCurrentWork();
        }

        // Budget warning at 80%, for a turn that goes on with its agent's cap
        // not yet reached.
        if (
          !agentCapReached &&
          budget.limit !== null &&
          budget.limit > 0 &&
          budget.spent / budget.limit >= 0.8
        ) {
          const pct = ((budget.spent / budget.limit) * 100).toFixed(0);
          log.warn('Agent approaching budget limit', {
            agentId: agent.id,
            spent: budget.spent,
            limit: budget.limit,
            percent: pct,
          });
          yield {
            type: 'warning',
            code: 'budget_warning',
            message: `This agent has used ${pct}% of its $${budget.limit.toFixed(2)} monthly budget.`,
          };
        }
        return false;
      };

      // Resolve the effective per-turn cost cap lazily.
      //
      // Improvement #39 — runaway-loop guard for chat. The check itself
      // runs inside the tool loop after every LLM cost. `undefined`
      // means "no per-turn cap" — the monthly budget above still
      // applies.
      //
      // Lazy resolution: most turns have no cap to enforce, and the
      // resolution requires reading the settings singleton. We defer
      // that I/O until the first LLM cost is recorded — or the first
      // summariser call, which checks its own spend against the cap
      // before it starts — then cache the result for the rest of the turn. Agents that explicitly
      // set their own cap skip the settings lookup entirely.
      let maxCostPerTurnUsd: number | undefined | null = null; // null = "not yet resolved"
      const resolvePerTurnCap = async (): Promise<number | undefined> => {
        if (maxCostPerTurnUsd !== null) return maxCostPerTurnUsd;
        if (agent.maxCostPerTurnUsd !== null && agent.maxCostPerTurnUsd !== undefined) {
          maxCostPerTurnUsd = resolveMaxCostPerTurn({
            agentDefault: agent.maxCostPerTurnUsd,
            settingsDefault: null,
          });
          return maxCostPerTurnUsd;
        }
        // Settings lookup is best-effort. If it fails (DB hiccup,
        // partial migration), treat as "no org cap" rather than
        // killing the chat — the user's request shouldn't fail
        // because the OPS table is briefly unavailable.
        try {
          const turnCapSettings = await getOrchestrationSettings();
          maxCostPerTurnUsd = resolveMaxCostPerTurn({
            agentDefault: null,
            settingsDefault: turnCapSettings.defaultMaxCostPerTurnUsd,
          });
        } catch (err) {
          log.warn(
            'Failed to load orchestration settings for per-turn cost cap; proceeding uncapped',
            {
              agentId: agent.id,
              error: err instanceof Error ? err.message : String(err),
            }
          );
          maxCostPerTurnUsd = undefined;
        }
        return maxCostPerTurnUsd;
      };

      // Attachment gate — fail fast before persisting a user message or
      // creating a conversation if the request carries attachments that
      // the agent or platform cannot serve. Three orthogonal checks
      // run before any expensive work:
      //   1. Per-agent toggle (`enableImageInput` / `enableDocumentInput`)
      //   2. Org-wide kill switch (`imageInputGloballyEnabled` /
      //      `documentInputGloballyEnabled`)
      //   3. Model capability (`'vision'` / `'documents'`)
      //
      // Each failure produces a discrete SSE error code so the UI can
      // map to a precise user-facing message.
      // Resolve the turn shape once, up front (#474). Exactly one of `message`
      // (the user typed) or `openingTurn` (the app composed an agent-first turn)
      // drives everything downstream: whether a `role:'user'` row is persisted,
      // what the injection scanner sees, and how the conversation is titled.
      const openingContent = request.openingTurn?.content?.trim() ?? '';
      const userText = request.message?.trim() ?? '';
      const attachments = request.attachments ?? [];
      if (!userText && !openingContent && attachments.length === 0) {
        // `message` became optional to allow an opening turn, so an empty turn is
        // now expressible and has to be rejected explicitly rather than silently
        // sending an empty user message to the provider.
        //
        // Attachments count as a turn. The embed surface deliberately allows an
        // empty `message` when the person sent files — a vision turn is commonly
        // a single photo with no text body — and its own boundary check
        // (`app/api/v1/embed/chat/stream/route.ts`) already requires text OR an
        // attachment. Rejecting on empty text alone would break that path.
        throw new ChatError(
          'invalid_request',
          'A chat turn requires `message`, `openingTurn.content`, or an attachment.'
        );
      }
      // A user message always wins: if the caller sent both, the person's own
      // words are the turn, and the opener is ignored rather than prepended.
      // An attachment-only turn is a *user* turn with empty text, not an opener —
      // `openingContent` is empty there, so `turnText` stays '' and the
      // `role:'user'` row is still persisted, carrying the attachments.
      const isOpeningTurn = !userText && !!openingContent;
      const turnText = isOpeningTurn ? openingContent : userText;

      const hasImageAttachments = attachments.some((a) => a.mediaType.startsWith('image/'));
      // Every attachment that is not an image is a document for the two
      // document switches: a PDF, and the text, CSV, markdown and DOCX files
      // that go to the model as text (owner ruling, 2 Jan 2027, t-1263). An
      // agent or an install with document input off takes none of them.
      const documentAttachments = attachments.filter((a) => !a.mediaType.startsWith('image/'));
      const hasDocumentAttachments = documentAttachments.length > 0;
      // The sentence names PDFs when that is all the turn carries, as before.
      const documentNoun = documentAttachments.every((a) => a.mediaType === 'application/pdf')
        ? 'PDF'
        : 'Document';
      if (hasImageAttachments || hasDocumentAttachments) {
        // Settings load is cheap (singleton) — only fetched when there
        // are attachments to gate.
        const attachmentSettings = await prisma.aiOrchestrationSettings.findUnique({
          where: { slug: 'global' },
          select: { imageInputGloballyEnabled: true, documentInputGloballyEnabled: true },
        });

        if (hasImageAttachments) {
          if (!agent.enableImageInput) {
            yield errorEvent(
              'IMAGE_DISABLED',
              'Image input is not enabled for this agent. Ask an admin to turn it on.'
            );
            return;
          }
          if (attachmentSettings && attachmentSettings.imageInputGloballyEnabled === false) {
            yield errorEvent(
              'IMAGE_DISABLED',
              'Image input is currently disabled platform-wide. Try again later.'
            );
            return;
          }
        }

        if (hasDocumentAttachments) {
          if (!agent.enableDocumentInput) {
            yield errorEvent(
              'PDF_DISABLED',
              `${documentNoun} input is not enabled for this agent. Ask an admin to turn it on.`
            );
            return;
          }
          if (attachmentSettings && attachmentSettings.documentInputGloballyEnabled === false) {
            yield errorEvent(
              'PDF_DISABLED',
              `${documentNoun} input is currently disabled platform-wide. Try again later.`
            );
            return;
          }
        }
      }

      // Attachment preparation (§129): each file is read before the message
      // is built, and before the user's message or a new conversation is
      // saved, under the policy the privacy stage will run the turn's call to
      // the agent's provider under. A document read to text goes as a text
      // part the stage masks; a file nothing can read, under a mode that
      // changes what is sent, ends the turn here naming it, with nothing
      // saved or sent. Held for this turn only, reused by every request of
      // its tool loop, and never stored (owner ruling 3). After the switches
      // above, which refuse a kind of file outright, and before routing, so
      // routing classifies what a document says. With the agent's
      // `sendUncheckedAttachments` switch on (t-1259), a file nothing can read
      // goes as uploaded under `pseudonymise` and `redact` instead, and the
      // turn's privacy record names it; never under `block`.
      let attachmentParts: ContentPart[] | undefined;
      let sendsImage = false;
      let sendsDocumentFile = false;
      if (attachments.length > 0 && !isOpeningTurn) {
        const prepared = await prepareAttachments(attachments, {
          policy: await attachmentPolicyFor(
            {
              slug: resolvedBinding.providerSlug,
              isLocal: await isLocalProvider(resolvedBinding.providerSlug),
            },
            request.signal
          ),
          sendUnchecked: agent.sendUncheckedAttachments,
          ...(request.signal ? { signal: request.signal } : {}),
        });
        if (prepared.unreadable.length > 0) {
          yield errorEvent(ATTACHMENT_UNREADABLE, unreadableMessage(prepared.unreadable));
          return;
        }
        attachmentParts = prepared.parts;
        sendsImage = prepared.sendsImage;
        sendsDocumentFile = prepared.sendsDocumentFile;
      }

      // Capability gate — the resolved chat model must carry every
      // attachment capability what the turn sends needs: `vision` for an
      // image sent as a file, `documents` for a PDF sent as a file. A
      // document sent as text needs neither (§129). Vision and documents are
      // intrinsic chat-model capabilities (no fallback model), so a mismatch
      // is a configuration error the user must resolve.
      const unsupported = await attachmentGateError(
        resolvedBinding.providerSlug,
        resolvedModel,
        sendsImage,
        sendsDocumentFile,
        "This agent's model"
      );
      if (unsupported) {
        yield unsupported;
        return;
      }

      // The model for confidential messages (§130 t-1038). A turn whose
      // agent's provider a group's policy does not permit for what the
      // conversation holds is answered on it instead: chosen before anything
      // is built from the binding, so the history budget, the summariser, the
      // cost log and the trace all use the model that answers. The stage
      // cannot do it: by then the provider and model are fixed, and a
      // fallback is sent the primary's model id. Before the user's message is
      // saved, so a turn the new model cannot serve ends without leaving it
      // unanswered. Returns the error that ends the turn when the moved model
      // cannot read the turn's attachments (the gate above asked about the
      // agent's).
      const routeTurn = async (
        history: readonly AiMessage[],
        metadata: Prisma.JsonValue | null
      ): Promise<{ route: ConfidentialRoute; unsupported: ChatEvent | null }> => {
        const routed = await routeConfidentialTurn({
          binding: resolvedBinding,
          messages: [
            ...history.map((m) => ({ role: m.role, content: m.content })),
            {
              role: isOpeningTurn ? 'system' : 'user',
              // A document read to text is classified with the message it came with.
              content: attachmentParts
                ? [{ type: 'text', text: turnText }, ...attachmentParts]
                : turnText,
            },
          ],
          sticky: readFlaggedGroups(metadata),
          ...(request.signal ? { signal: request.signal } : {}),
        });
        const unsupported =
          routed.kind === 'move'
            ? await attachmentGateError(
                routed.binding.providerSlug,
                routed.binding.model,
                sendsImage,
                sendsDocumentFile,
                'The model for confidential messages'
              )
            : null;
        return { route: routed, unsupported };
      };
      // A new conversation has no history and nothing kept on it, so it is
      // routed before it is created: a turn its moved model cannot serve then
      // creates nothing, as the gate above.
      let routing = request.conversationId ? null : await routeTurn([], null);
      if (routing?.unsupported) {
        yield routing.unsupported;
        return;
      }
      // …and so is a reached cap's say on it: a refused turn creates nothing.
      if (routing && (yield* capsEndTurn(routing.route.binding))) return;

      // Load cap settings once — used for conversation and message limits.
      const capSettings = await prisma.aiOrchestrationSettings.findUnique({
        where: { slug: 'global' },
        select: { maxConversationsPerUser: true, maxMessagesPerConversation: true },
      });

      const conversation = await this.loadOrCreateConversation(
        agent,
        request,
        capSettings?.maxConversationsPerUser ?? null
      );
      conversationId = conversation.id;
      noted.conversationId = conversation.id;
      bindPrivacyScope(privacyScope, { scopeId: `conversation:${conversation.id}` });
      setSpanAttributes(chatSpan, { [SUNRISE_CONVERSATION_ID]: conversation.id });
      // The stored summary, if there is a usable one. A pin with no text behind
      // it covers nothing, whatever it says — and neither does a pin behind the
      // placeholder. Rows written before #654 persisted `fellBack` results
      // unconditionally, so live conversations exist whose `summary` IS
      // `[Summary unavailable …]`; folding one forward would carry the apology
      // into every future summary.
      let storedSummary: string | null =
        conversation.summary && !isPlaceholderSummary(conversation.summary)
          ? conversation.summary
          : null;
      // What the database holds for the pin right now. Every write below is a
      // compare-and-set against it, so a concurrent turn that moved the pin is
      // never overwritten with a summary built from the old one.
      let casPin: string | null = conversation.summaryUpToMessageId ?? null;
      // History is read from the pin onward, so the summary always sees every
      // row after the point it covers (#655). Without a pin — or when its row is
      // gone — it is the newest rows, and what lies before them is announced.
      const summaryPin =
        storedSummary && conversation.summaryUpToMessageId
          ? await this.resolvePin(
              conversation.id,
              request.userId,
              conversation.summaryUpToMessageId
            )
          : null;
      let history: AiMessage[];
      let historyOverflow = false;
      let lastFetched: HistoryPin | null = null;
      let omittedBeforeHistory = 0;
      if (summaryPin) {
        const read = await this.loadHistoryFromPin(conversation.id, request.userId, summaryPin);
        history = read.rows;
        historyOverflow = read.overflow;
        lastFetched = read.lastFetched;
      } else {
        const read = await this.loadNewestHistory(conversation.id, request.userId, null);
        history = read.rows;
        omittedBeforeHistory = read.omitted;
      }

      if (!routing) {
        routing = await routeTurn(history, conversation.metadata);
        if (routing.unsupported) {
          yield routing.unsupported;
          return;
        }
        if (yield* capsEndTurn(routing.route.binding)) return;
      }

      // Enforce message-per-conversation cap using actual DB count, after a
      // reached budget cap has had its say, so that refusal (and its webhook)
      // is not pre-empted by this one
      // (a history read returns at most HISTORY_LOAD_LIMIT rows, so
      // history.length can't detect conversations that exceed it).
      const maxMessages = capSettings?.maxMessagesPerConversation ?? null;
      if (maxMessages !== null) {
        const messageCount = await prisma.aiMessage.count({
          where: {
            conversationId: conversation.id,
            conversation: conversationOwner(request.userId),
          },
        });
        if (messageCount >= maxMessages) {
          throw new ChatError(
            'conversation_length_cap_reached',
            `This conversation has reached the maximum length (${maxMessages} messages). Please start a new conversation.`
          );
        }
      }

      const { route } = routing;
      await keepFlaggedGroups(
        { id: conversation.id, ...conversationOwner(request.userId) },
        route.found,
        conversation.metadata
      );
      resolvedBinding = route.binding;
      resolvedModel = route.binding.model;
      resolvedFallbackProviders = route.binding.fallbacks;
      if (route.kind === 'move') {
        noted.movedTo = route.to;
        setSpanAttributes(chatSpan, { [GEN_AI_REQUEST_MODEL]: resolvedModel });
        log.info('Chat turn moved to the model for confidential messages', {
          agentSlug: request.agentSlug,
          conversationId: conversation.id,
          provider: resolvedBinding.providerSlug,
        });
      }

      // Persist the user message up front so a mid-stream crash still
      // leaves an audit trail.
      //
      // An opening turn (#474) persists NOTHING here: the whole point is that no
      // `role:'user'` row appears in the person's transcript carrying words they
      // did not write. The opener reaches the model as a `system` message via the
      // message-builder instead.
      const userMessage = isOpeningTurn
        ? null
        : await persistTurnRow({
            conversationId: conversation.id,
            role: 'user',
            content: turnText,
            agentVersionId,
            // Fork-owned marker (#475), stored under a namespaced key so it can
            // never collide with a platform metadata field.
            ...(request.messageMetadata ? { metadata: { app: request.messageMetadata } } : {}),
          });

      // Mirror to the evaluation log when this chat turn is running
      // inside an evaluation session. No-op otherwise. Skipped for an opening
      // turn — there was no user input to mirror.
      if (userMessage) {
        await this.writeEvaluationLog({
          contextType: request.contextType,
          contextId: request.contextId,
          userId: request.userId,
          eventType: 'user_input',
          content: turnText,
          messageId: userMessage.id,
        });
      }

      yield {
        type: 'start',
        conversationId: conversation.id,
        // Omitted on an opening turn: there is no user message to reference.
        ...(userMessage ? { messageId: userMessage.id } : {}),
      };

      // Emit hook event for message creation. Not fired for an opening turn —
      // no message.created event, because no message was created; a subscriber
      // reacting to "the user said something" must not see a phantom.
      if (userMessage) {
        emitHookEvent('message.created', {
          conversationId: conversation.id,
          messageId: userMessage.id,
          agentSlug: request.agentSlug,
          agentId: agent.id,
          ...conversationOwner(request.userId),
          role: 'user',
        });
      }

      // Guard-floor seam: a fork can RAISE any of the three inline guards
      // (input / output / citation) to a minimum mode for this turn, keyed on
      // the turn's (contextType, contextId, agentId). Collected once here and
      // applied at each guard below. Empty registry → `{}` → guard modes
      // resolve exactly as before (inert in vanilla Sunrise).
      const guardFloors: GuardFloors = await collectGuardFloors({
        contextType: request.contextType,
        contextId: request.contextId,
        agentId: agent.id,
      });

      // Guard-events seam: when an inline guard flags below, the handler emits
      // a fire-and-forget event so a fork can OBSERVE the firing and react
      // (notify / log / escalate). Built once here and reused at each guard.
      // Empty registry → no-op (inert in vanilla Sunrise).
      const guardEventContext: GuardEventContext = {
        contextType: request.contextType,
        contextId: request.contextId,
        agentId: agent.id,
        userId: request.userId,
        ...(isEmbedUserId(request.userId) ? { embedVisitorId: request.userId } : {}),
        conversationId: conversation.id,
      };

      // Input guard — mode-dependent behaviour
      // Only user-supplied text is scanned. An opening turn is composed by the
      // app's own server code, so scanning it would flag the app's instructions
      // to its own agent as an injection attempt.
      const scanResult = isOpeningTurn
        ? { flagged: false as const, patterns: [] as string[] }
        : scanForInjection(turnText);
      if (scanResult.flagged) {
        log.warn('Potential prompt injection detected', {
          agentSlug: request.agentSlug,
          conversationId: conversation.id,
          patterns: scanResult.patterns,
          // Never log message content
        });

        // Agent-level override takes precedence over global setting
        let guardMode: string = agent.inputGuardMode ?? 'log_only';
        if (!agent.inputGuardMode) {
          try {
            const settings = await getOrchestrationSettings();
            guardMode = settings.inputGuardMode ?? 'none';
          } catch {
            logger.warn(
              'Failed to load orchestration settings for input guard mode, falling back to log_only'
            );
          }
        }

        // Raise to the strictest registered floor for this turn (no-op when none).
        guardMode = applyGuardFloor('input', guardMode, guardFloors);

        // Post-detection observation (fire-and-forget; emitted before the block
        // short-circuit so a `block` outcome is still observed).
        emitGuardEvent(guardEventContext, 'input', guardMode);

        if (guardMode === 'block') {
          yield await endWithError('input_blocked', 'Message blocked by security policy.');
          return;
        }
        if (guardMode === 'warn_and_continue') {
          yield {
            type: 'warning',
            code: 'input_flagged',
            message: 'Your message was flagged for review but processing continues.',
          };
        }
      }

      // Rolling summary — when history exceeds the window, the messages that
      // fall out are represented by a summary instead of being dropped silently.
      //
      // The summary covers a **prefix** of the conversation, and
      // `conversation.summaryUpToMessageId` names the newest message inside it.
      // History is read from that pin onward (#655), so the rows loaded are
      // exactly the ones the summary does not describe. After a summarisation the
      // pin sits a lookahead past what the turn needed, so the next few turns'
      // rows stay within the cap and nothing runs — which is what the equality
      // check this replaced could never achieve: the boundary of a sliding window
      // moves by about two messages a turn, so every turn past the window paid
      // for a fresh summarisation (#654).
      //
      // `historyDropCount` is then handed to the message builder so the prompt
      // drops exactly what the summary covers. Two boundaries that have to agree
      // is what went wrong the first time; there is now one, and it is this one.
      let conversationSummary: string | undefined;
      let summarizerSideEffect: SideEffectModelUsage | undefined;
      let historyDropCount = 0;
      let summaryCoversCount = 0;

      // `historyRows` is indexed INTERCHANGEABLY with `history` below — the
      // summary's pin is read back from `history`, and the rows the summariser
      // sees are sliced out of `historyRows`. Keep this a strict 1:1 `map`:
      // adding a `filter` here desynchronises the two and the summary silently
      // covers the wrong messages. (A boundary that has to agree with another
      // one is the exact shape #654 was; this is the last of them.)
      const toHistoryRow = (m: AiMessage) => {
        // Rehydrate tool_calls the assistant requested on this turn so
        // the next LLM call's history has them. Persisted in metadata
        // because `AiMessage` has no scalar column for them; without
        // this rehydration, tool-call-only assistant turns (common for
        // reasoning models) leave the following `tool` rows orphaned
        // and OpenAI returns HTTP 400.
        const metadata = (m.metadata ?? null) as MessageMetadata | null;
        const toolCalls =
          m.role === 'assistant' && metadata?.toolCalls && metadata.toolCalls.length > 0
            ? metadata.toolCalls
            : null;
        return {
          role: m.role,
          content: m.content,
          toolCallId: m.toolCallId,
          ...(toolCalls ? { toolCalls } : {}),
        };
      };

      // Summariser budget for this turn. Every call is one the user waits behind
      // and pays for, so: at most SUMMARY_MAX_CALLS_PER_TURN of them in total,
      // their cost counts toward the per-turn cap (it seeds `turnCostUsd` below),
      // none starts once the client has gone, and none starts once their spend
      // alone has reached the cap. What was done is persisted per call, so the
      // next turn carries on (#655).
      let summariserCalls = 0;
      let summariserCostUsd = 0;
      const summariserAllowed = async (): Promise<boolean> => {
        if (summariserCalls >= SUMMARY_MAX_CALLS_PER_TURN || request.signal?.aborted) return false;
        const turnCap = await resolvePerTurnCap();
        return turnCap === undefined || summariserCostUsd < turnCap;
      };

      /** One summariser call, with the options every call carries. */
      const runSummariser = async (
        rows: ReturnType<typeof toHistoryRow>[],
        previousSummary?: string
      ) => {
        summariserCalls += 1;
        const result = await summarizeMessages(
          clipForSummary(rows),
          resolvedBinding.providerSlug,
          resolvedFallbackProviders,
          {
            ...(previousSummary ? { previousSummary } : {}),
            ...(resolvedBinding.provenance ? { provenance: resolvedBinding.provenance } : {}),
            // A moved turn's summary holds what moved it: made on the model
            // for confidential messages, not the routing default (§130 t-1038).
            ...(route.kind === 'move' ? { model: resolvedModel } : {}),
            // A summary stays on the conversation's provider: a routing default
            // naming another gives way to this model (§136 t-1068).
            conversationModel: resolvedModel,
            // The roster table in `.context/orchestration/capabilities.md`
            // names this boundary as carrying the caller's tags. It has to
            // actually carry them, or the doc is asserting something false
            // about the line it was written for.
            ...(request.costLogMetadata ? { costLogMetadata: request.costLogMetadata } : {}),
            // Real foreign keys, both of them. The literals that used to sit
            // here (`'system'` / `'summary'`) violated each one, so every
            // summary's cost row was rejected and swallowed — see #654.
            agentId: agent.id,
            conversationId: conversation.id,
            // The summary is spend this user's turn caused, so it is
            // attributed to them like the turn itself — see #654 for what
            // happens when this boundary drops a cost row's real keys.
            userId: userIdForUserRef(request.userId),
            ...(request.signal ? { signal: request.signal } : {}),
          }
        );
        // Money is spent whether or not the text was usable (an empty completion
        // is a fallback that still cost tokens), and so is the call's side-effect row.
        if (typeof result.costUsd === 'number') summariserCostUsd += result.costUsd;
        if (result.model) {
          const prev = summarizerSideEffect;
          const sum = (a: number | undefined, b: number | undefined): number | undefined =>
            typeof a === 'number' || typeof b === 'number' ? (a ?? 0) + (b ?? 0) : undefined;
          const inputTokens = sum(prev?.inputTokens, result.inputTokens);
          const outputTokens = sum(prev?.outputTokens, result.outputTokens);
          const costUsd = sum(prev?.costUsd, result.costUsd);
          summarizerSideEffect = {
            kind: 'summarizer',
            model: result.model,
            ...(result.provider ? { provider: result.provider } : {}),
            callCount: (prev?.callCount ?? 0) + 1,
            ...(typeof inputTokens === 'number' ? { inputTokens } : {}),
            ...(typeof outputTokens === 'number' ? { outputTokens } : {}),
            ...(typeof costUsd === 'number' ? { costUsd } : {}),
          };
        }
        return result;
      };

      // Persist a summary and its pin TOGETHER, and only if the pin is still the
      // one this turn read: a concurrent turn may have moved it, and pairing this
      // turn's text with that turn's pin (or the reverse) would claim coverage
      // nothing has. Losing the race discards this fold; this turn still uses it.
      let persistable = true;
      const persistSummary = async (summary: string, pinId: string): Promise<boolean> => {
        if (!persistable || request.signal?.aborted) return false;
        const written = await prisma.aiConversation.updateMany({
          where: {
            id: conversation.id,
            ...conversationOwner(request.userId),
            summaryUpToMessageId: casPin,
          },
          data: { summary, summaryUpToMessageId: pinId },
        });
        if (written.count === 0) {
          persistable = false;
          return false;
        }
        casPin = pinId;
        return true;
      };

      // What the stored text says it may not describe is kept OUT of what the
      // summariser is given and put back by us afterwards, so a model that
      // paraphrases a summary cannot paraphrase the gap away.
      let stored = storedSummary ? splitGapNote(storedSummary) : { gap: 0, body: '' };

      // Catch-up. More than the load limit of rows follow the pin — a long
      // summariser outage, or a run of turns that wrote a great many rows (one
      // parallel tool dispatch saves a row per call). What was read is the oldest
      // of them, so fold part of it into the summary, move the pin, and read
      // again, until everything after the pin fits. The summary always covers a
      // contiguous prefix; nothing is skipped (#655).
      let currentPin = summaryPin;
      const advanceTo = async (pin: HistoryPin, summary: string): Promise<boolean> => {
        if (!(await persistSummary(summary, pin.id))) return false;
        currentPin = pin;
        const next = await this.loadHistoryFromPin(
          conversation.id,
          request.userId,
          pin,
          userMessage?.id
        );
        history = next.rows;
        historyOverflow = next.overflow;
        lastFetched = next.lastFetched;
        return true;
      };
      let markerSkips = 0;
      while (historyOverflow && currentPin && !request.signal?.aborted) {
        // Rows as many as fit one call once clipped, never more than the
        // configured pass size, and at least one so the pin can move.
        const rows = history.map(toHistoryRow);
        const take = Math.min(SUMMARY_CATCHUP_MESSAGES, countWithinChunkBudget(rows));
        if (take === 0) {
          // Everything read was left out of history (error markers, or a
          // privacy-refused turn's rows): nothing to summarise, nothing to
          // lose. Move the pin past them so the next read gets further.
          // Bounded like the calls are: each skip is a write and a read.
          markerSkips += 1;
          if (
            markerSkips > SUMMARY_MAX_CALLS_PER_TURN * 4 ||
            !lastFetched ||
            !(await advanceTo(lastFetched, storedSummary ?? ''))
          ) {
            break;
          }
          continue;
        }
        if (!(await summariserAllowed())) break;
        yield { type: 'status', message: 'Summarizing conversation history...' };
        const folded = await runSummariser(rows.slice(0, take), stored.body);
        if (folded.fellBack) break;
        const last = history[take - 1];
        const text = withGapNote(splitGapNote(folded.summary).body, stored.gap);
        if (!(await advanceTo({ id: last.id, createdAt: last.createdAt }, text))) break;
        storedSummary = text;
        stored = splitGapNote(text);
      }
      // Still more rows after the pin than one read holds — the summariser could
      // not run, the call budget was spent, the client left, or a concurrent turn
      // moved the pin. The stored summary stays exactly as it is; show the newest
      // rows and announce the ones between the pin and them. Explicit, not
      // silent; the next turn picks up from the pin as persisted.
      const catchUpIncomplete = historyOverflow;
      if (catchUpIncomplete) {
        const newest = await this.loadNewestHistory(
          conversation.id,
          request.userId,
          currentPin,
          userMessage?.id
        );
        history = newest.rows;
        omittedBeforeHistory = newest.omitted;
      }

      const historyRows = history.map(toHistoryRow);
      const effectiveMessageCap =
        typeof agent.maxHistoryMessages === 'number' && agent.maxHistoryMessages >= 0
          ? agent.maxHistoryMessages
          : MAX_HISTORY_MESSAGES;

      // The minimum number of leading rows that must leave the prompt for it to
      // respect the cap. Zero means the whole history fits. A stored summary is
      // still rendered then — it describes the rows before the first one loaded.
      //
      // At least one when the read did not reach everything: rows older than the
      // newest window are in nothing, and only a summary — pinned inside what was
      // read, with the gap recorded in its text — makes later turns read from a
      // pin and stops the gap re-announcing forever. Without it a cap at or above
      // the load limit never summarises at all (#655).
      const requiredDrop = Math.max(
        omittedBeforeHistory > 0 && historyRows.length > 0 ? 1 : 0,
        historyRows.length - effectiveMessageCap
      );

      // Nothing new is summarised: keep the stored text as it is, drop only what
      // the cap demands (the builder applies that), and say what is not covered.
      const keepStoredSummary = (): void => {
        conversationSummary = storedSummary ?? undefined;
        historyDropCount = Math.max(0, historyRows.length - effectiveMessageCap);
        // The stored summary describes only rows older than anything loaded, so
        // it covers none of what is dropped *here*: the builder labels it without
        // a count and announces the dropped rows as omitted.
        summaryCoversCount = 0;
      };

      if (catchUpIncomplete || requiredDrop === 0) {
        // The stored summary, if any, is rendered either way — it describes the
        // rows before the first one loaded, and rendering it is what stops them
        // being lost when the cap is raised or the summary was kept (#655). A
        // catch-up that could not finish drops only the cap's own rows.
        keepStoredSummary();
      } else if (!(await summariserAllowed())) {
        keepStoredSummary();
      } else {
        // Extend the prefix past what this turn needs, so the next few turns'
        // rows still fit the cap and no call is needed.
        // The lookahead never takes more than half the agent's window.
        // Unclamped, a small `maxHistoryMessages` loses everything: at a cap
        // of 4, a fixed 10-message lookahead summarises all 5 loaded rows and
        // the prompt gets ZERO verbatim history — including the assistant
        // turn the user is replying to — and it recurs every third turn.
        // `maxHistoryMessages` is validated `min(0).max(500)`, so small caps
        // are a supported configuration, not a misuse.
        //
        // At the default cap of 50 this is `min(10, 25)` = 10, so the reuse
        // win is untouched. Cap `0` — the documented stateless agent — clamps
        // to 0, which is exactly the pure-summary view that setting asks for.
        //
        // **The reuse win does not survive at caps of 1-3.** A lookahead of 0
        // or 1 is exhausted by the next turn's two new messages, so those
        // agents summarise on every turn — the #654 cadence, for them
        // unchanged. That is inherent, not a gap: with a two-message window
        // there is no room to summarise ahead AND keep anything verbatim, and
        // keeping the last exchange is worth more. What DID change for them is
        // the price — each call now folds ~2 new messages into the stored
        // text instead of re-deriving the whole prefix. Do not read the
        // "one call serves ~5 turns" figure as covering these agents.
        const lookahead = Math.min(SUMMARY_LOOKAHEAD_MESSAGES, Math.floor(effectiveMessageCap / 2));
        // And no further than one call's character budget allows: rows already
        // clipped can still add up to more than a summariser can take, and a call
        // that always fails is paid for again every turn. Rows past it are left
        // for the next turn, which reads from the pin this one persists.
        const targetIdx = Math.min(
          requiredDrop - 1 + lookahead,
          historyRows.length - 1,
          countWithinChunkBudget(historyRows) - 1
        );

        yield { type: 'status', message: 'Summarizing conversation history...' };
        const summarizeResult = await runSummariser(
          historyRows.slice(0, targetIdx + 1),
          stored.body
        );

        if (summarizeResult.fellBack || request.signal?.aborted) {
          // The summariser did not run. Persisting now would overwrite a good
          // summary with a placeholder *and* record it as covering messages
          // that nothing describes — permanently, from one transient provider
          // error. Keep what is stored and let the next turn try again.
          //
          // Never the placeholder: on this path `summarizeResult.summary` is the
          // stored body when there is one and the placeholder when there is not,
          // and the placeholder is not a summary.
          keepStoredSummary();
        } else {
          // Rows the read never reached — the stored text's own gap, plus any
          // rows older than the newest window — are written into the saved text
          // by us, at its head, where the next fold leaves them alone.
          const text = withGapNote(
            splitGapNote(summarizeResult.summary).body,
            stored.gap + omittedBeforeHistory
          );
          conversationSummary = text;
          historyDropCount = targetIdx + 1;
          summaryCoversCount = targetIdx + 1;
          // The gap is now part of the summary's own text, so it is not also
          // announced as omitted rows.
          omittedBeforeHistory = 0;
          // Persist for future turns, pinned to the newest message the summary
          // now covers (a lost compare-and-set just skips it).
          await persistSummary(text, history[targetIdx].id);
        }
      }

      // Three independent reads, none of which depends on the others, and all
      // of which sit between the request and the first token the user sees.
      // Run serially they cost the sum of three app→Postgres round trips —
      // which is most of the pre-token latency when the two aren't co-located,
      // as on serverless. Batched, the cost is the slowest one.
      //
      // `capabilityDefinitions` isn't consumed until the tool loop below; it's
      // hoisted here because nothing between the two points affects it. Keep it
      // that way — moving a read that depends on the resolved prompt or the
      // built messages into this batch would be a real reordering, not a
      // scheduling change.
      const [contextBlock, memoryRows, { boundToolCount, offered: capabilityDefinitions }] =
        await Promise.all([
          request.contextType && request.contextId
            ? buildContext(request.contextType, request.contextId, {
                userId: request.userId,
              })
            : Promise.resolve(null),
          // Per-user-per-agent memories for context injection. An embed visitor
          // has none (the `user-memory` capability refuses them), so the read
          // is skipped rather than sent to find nothing.
          isEmbedUserId(request.userId)
            ? Promise.resolve([])
            : prisma.aiUserMemory.findMany({
                where: { userId: request.userId, agentId: agent.id },
                orderBy: { updatedAt: 'desc' },
                take: 50,
                select: { id: true, key: true, value: true, updatedAt: true },
              }),
          // Tool-narrowing seam: a fork may take some of the agent's tools away
          // for this person on this turn (never add one). Chained onto the read
          // so the batch's cost stays the slowest of three. Empty registry →
          // the same list back (inert in vanilla Sunrise); a narrower that fails
          // → no tools (fails closed). The narrowed list is also what dispatch
          // accepts — see `advertisedToolNames` below. `boundToolCount` is the
          // count before narrowing, so a narrower changes the tools offered and
          // nothing else (see `responseFormat` below).
          getCapabilityDefinitions(agent.id).then(async (definitions) => ({
            boundToolCount: definitions.length,
            offered: await narrowOfferedTools(definitions, {
              agentId: agent.id,
              agentSlug: agent.slug,
              userId: request.userId,
              ...(isEmbedUserId(request.userId) ? { embedVisitorId: request.userId } : {}),
              conversationId: conversation.id,
              contextType: request.contextType,
              contextId: request.contextId,
              ...(request.scope ? { scope: request.scope } : {}),
            }),
          })),
        ]);

      // Resolve the context window for token-aware truncation.
      // Agent-level maxHistoryTokens overrides the model's context window.
      const modelInfo = getModel(resolvedModel);
      const contextWindowTokens = agent.maxHistoryTokens ?? modelInfo?.maxContext ?? undefined;

      // Resolve persona / voice / guardrails against the agent's profile
      // (if any). The agent's own values either inherit (blank), replace
      // (override mode), or extend (append mode) the profile defaults —
      // see lib/orchestration/agents/resolve-effective-prompt.ts.
      const resolvedPrompt = resolveEffectivePrompt(
        {
          systemInstructions: agent.systemInstructions,
          persona: agent.persona,
          brandVoiceInstructions: agent.brandVoiceInstructions,
          guardrails: agent.guardrails,
          personaMode: agent.personaMode as 'override' | 'append',
          voiceMode: agent.voiceMode as 'override' | 'append',
          guardrailsMode: agent.guardrailsMode as 'override' | 'append',
        },
        agent.profile
      );

      const {
        messages: initialMessages,
        sources: initialSources,
        breakdown: initialBreakdown,
      } = buildMessagesAndBreakdown({
        systemInstructions: resolvedPrompt.systemInstructions,
        contextBlock,
        history: historyRows,
        newUserMessage: isOpeningTurn ? '' : turnText,
        ...(isOpeningTurn ? { openingTurn: turnText } : {}),
        ...(attachmentParts ? { attachmentParts } : {}),
        conversationSummary,
        userMemories: memoryRows.length > 0 ? memoryRows : undefined,
        persona: resolvedPrompt.persona,
        brandVoiceInstructions: resolvedPrompt.brandVoiceInstructions,
        guardrails: resolvedPrompt.guardrails,
        contextWindowTokens,
        reserveTokens: agent.maxTokens ?? undefined,
        modelId: resolvedModel,
        maxHistoryMessages: agent.maxHistoryMessages,
        historyDropCount,
        conversationSummaryCovers: summaryCoversCount,
        omittedBeforeHistory,
      });
      let messages: LlmMessage[] = initialMessages;
      builtRequest = {
        sources: initialSources,
        historyRows: historyRows.map((row, i) => ({
          id: history[i].id,
          role: row.role,
          finishedReply:
            row.role === 'assistant' && row.content.length > 0 && !row.toolCalls?.length,
        })),
        summaryPin: conversationSummary ? casPin : null,
        agentId: agent.id,
        memories: memoryRows.map((m) => ({ id: m.id, updatedAt: m.updatedAt })),
      };

      const toolDefinitions: LlmToolDefinition[] = capabilityDefinitions.map((def) => ({
        name: def.name,
        description: def.description,
        parameters: def.parameters,
      }));

      // Per-agent "force knowledge retrieval" policy. When it fires we pin the
      // FIRST LLM iteration of this turn to search_knowledge_base (via
      // toolChoice) so the model grounds its answer instead of deciding on its
      // own. Later iterations (tool-result follow-ups) are never pinned, so the
      // model answers freely once it has the search results — this also avoids a
      // force-search loop. No-op unless the capability is actually enabled this
      // turn. See .context/orchestration/knowledge.md.
      const knowledgeSearchEnabled = toolDefinitions.some((t) => t.name === SEARCH_KNOWLEDGE_SLUG);
      // A stored summary means earlier turns exist, even when the rows read from
      // its pin onward hold no user message.
      const isFirstUserTurn =
        !conversationSummary &&
        omittedBeforeHistory === 0 &&
        !history.some((m) => m.role === 'user');
      const forcedToolChoice: LlmToolChoice | undefined = !knowledgeSearchEnabled
        ? undefined
        : agent.knowledgeRetrievalMode === 'every_turn'
          ? { name: SEARCH_KNOWLEDGE_SLUG }
          : agent.knowledgeRetrievalMode === 'first_turn' && isFirstUserTurn
            ? { name: SEARCH_KNOWLEDGE_SLUG }
            : agent.knowledgeRetrievalMode === 'keywords' &&
                matchesKnowledgeTrigger(turnText, agent.knowledgeTriggerKeywords)
              ? { name: SEARCH_KNOWLEDGE_SLUG }
              : undefined;

      // Admin-only: enrich the input breakdown with tool-definition
      // tokens so the chat UI can attribute scaffolding cost back to
      // capability schemas. Counting the serialised JSON over-estimates
      // slightly (providers strip whitespace), which keeps the strip
      // honest as an upper bound.
      if (request.includeTrace && toolDefinitions.length > 0) {
        // OpenAI doesn't tokenise the raw JSON of tool definitions —
        // internally each tool is reformatted into a TypeScript
        // namespace declaration. Counting the reformatted body matches
        // the model's actual attribution. For non-OpenAI providers
        // (Anthropic, Gemini) we fall back to the JSON serialisation,
        // which is still a conservative upper bound; the
        // `framingOverhead` row absorbs whatever drift remains so the
        // total reconciles to `usage.inputTokens` exactly.
        const useOpenAiCounter = isOpenAiModel(resolvedModel);
        const { tokens, formatted } = useOpenAiCounter
          ? countOpenAiToolDefinitionTokens(toolDefinitions, resolvedModel)
          : (() => {
              const json = JSON.stringify(toolDefinitions);
              return {
                tokens: estimateTokens(json, resolvedModel),
                formatted: json,
              };
            })();
        initialBreakdown.toolDefinitions = {
          tokens,
          chars: formatted.length,
          count: toolDefinitions.length,
          names: toolDefinitions.map((t) => t.name),
          content: formatted,
        };
        initialBreakdown.totalEstimated += tokens;
      }

      const {
        provider,
        usedSlug,
        breakerKey: usedBreakerKeyOrUndefined,
      } = await getProviderWithFallbacks(
        resolvedBinding.providerSlug,
        resolvedFallbackProviders,
        resolvedBinding.provenance
      );
      resolvedProviderSlug = usedSlug;
      resolvedBreakerKey = usedBreakerKeyOrUndefined ?? usedSlug;

      // Log a single `vision` cost row when the turn carries attachments,
      // once its provider is chosen: billed with the turn's call, so on that
      // provider's key. Fires once per turn, regardless of how the chat call
      // ends (success / error / tool-call iteration), because the platform
      // overhead is per-attachment, not per-completion. Per-token chat cost
      // still rolls up under the `chat` rows downstream.
      // Counted from what is sent as a file: a PDF read to text costs no
      // document overhead (§129).
      if (sendsImage || sendsDocumentFile) {
        const sentFiles = attachmentParts ?? [];
        const imageCount = sentFiles.filter((p) => p.type === 'image').length;
        const pdfCount = sentFiles.filter(
          (p) => p.type === 'document' && p.source.mediaType === 'application/pdf'
        ).length;
        void logCost({
          agentId: agent.id,
          conversationId: conversation.id,
          userId: userIdForUserRef(request.userId),
          model: resolvedModel,
          provider: usedSlug,
          ownKey: usesOrgOwnKey(provider),
          inputTokens: 0,
          outputTokens: 0,
          operation: CostOperation.VISION,
          imageCount,
          pdfCount,
          ...(request.costLogMetadata ? { metadata: request.costLogMetadata } : {}),
        });
      }

      // Extract responseFormat from agent metadata if configured
      const agentMetadata =
        agent.metadata && typeof agent.metadata === 'object' && !Array.isArray(agent.metadata)
          ? (agent.metadata as Record<string, unknown>)
          : null;
      const responseFormat = agentMetadata?.responseFormat as
        import('@/lib/orchestration/llm/types').LlmResponseFormat | undefined;

      // Remaining fallback providers for mid-stream retry
      const remainingFallbacks = [...resolvedFallbackProviders];
      // Slugs this turn has already streamed through, so failover never
      // retries one (the first is in the fallback list whenever
      // getProviderWithFallbacks had to choose a fallback).
      const triedSlugs = new Set<string>([usedSlug]);
      let currentProvider = provider;
      // A provider slug is the stable identifier of a configured LLM provider
      // (e.g. 'anthropic', 'openai'). This is the slug of the provider actually
      // serving the turn: it starts as the one `getProviderWithFallbacks`
      // returned and moves to the fallback's slug on mid-stream failover.
      // Persisted messages record this, not `resolvedBinding.providerSlug`
      // (the primary), so the transcript matches the cost log (#810).
      let currentProviderSlug = usedSlug;
      // The breaker of the provider that is serving the turn — after a
      // mid-stream failover, the fallback's, not the one first resolved. Its
      // success is credited here: crediting the primary cleared the failure it
      // had just recorded, so a primary failing every first attempt never
      // tripped its breaker (§120 t-744).
      let currentBreakerKey = resolvedBreakerKey;

      // Track consecutive per-tool failures to avoid burning iterations
      // on a tool that keeps crashing. After 2 failures the tool is
      // skipped and the LLM receives a "temporarily unavailable" message.
      const toolFailureCounts = new Map<string, number>();
      const TOOL_FAILURE_THRESHOLD = 2;

      /**
       * The tools this agent is actually allowed to call this turn.
       *
       * `toolDefinitions` is the set advertised to the model, built by
       * `getCapabilityDefinitions(agent.id)` from `AiAgentCapability` rows that
       * are explicitly enabled AND whose capability is active AND which the
       * dispatcher holds. A fork's tool narrowers may then have taken some
       * away for this person (`narrowOfferedTools`); what they took is refused
       * here too. Dispatch, however, took the tool name straight off
       * the model's emitted call — so a name the agent was never granted still
       * reached `capabilityDispatcher.dispatch`, where a MISSING pivot row
       * synthesizes a default-ALLOW binding and executes it unrestricted.
       *
       * That makes advertise and dispatch disagree in the dangerous direction:
       * a prompt-injected document (or a conversation resumed across a
       * capability being revoked, where the model's own earlier calls sit in
       * history and invite imitation) can name any globally-registered slug and
       * have it run. Checking the emitted name against the advertised set
       * closes it without changing the binding model — see the note on
       * `getAgentBinding` in the dispatcher for the other half.
       */
      const advertisedToolNames = new Set(toolDefinitions.map((t) => t.name));

      // Citation accumulator. Populated by citation-producing tools
      // (currently `search_knowledge_base`); markers are monotonic
      // across the whole turn so the LLM can reference any retrieved
      // chunk via `[N]` syntax. Surfaced via the `citations` SSE event
      // and persisted on the terminal assistant message metadata.
      const citations: Citation[] = [];
      let nextCitationMarker = 1;

      /**
       * Per-tool diagnostics accumulated across the whole turn. Populated
       * only when `request.includeTrace === true`. Each dispatch (single
       * or parallel branch) pushes one entry. Attached to the terminal
       * assistant message metadata so the post-hoc viewer can render
       * the same `<MessageTrace>` component without replaying the loop.
       */
      const turnToolCalls: ToolCallTrace[] = [];

      /**
       * Workflow execution IDs returned by `run_workflow` capability
       * calls during this turn (status=completed only). Drives the
       * workflow→message provenance snapshot at the terminal assistant
       * build site: the row is fetched, the terminal trace entry's
       * `output.sources` are lifted onto the assistant's `provenance.
       * workflowSources`, and the execution's `versionId` is pinned
       * onto the message's `workflowVersionId` scalar.
       *
       * Convention for multi-workflow turns: the message is pinned to
       * the LAST workflow execution. Multi-workflow chat turns are
       * exotic; the single-workflow case is overwhelmingly common.
       */
      const turnWorkflowExecutionIds: string[] = [];

      /**
       * In-process running total of THIS user turn's LLM cost — the
       * value the per-turn cap is checked against. Scoped to this
       * generator invocation (one user message turn). Updated after
       * every LLM iteration via `calculateCost` BEFORE the
       * fire-and-forget `logCost` write so the check never depends on
       * the DB write completing.
       *
       * Seeded with what the rolling summariser already spent this turn
       * (`summariserCostUsd`), which runs before the first LLM iteration.
       * Tool capabilities that invoke their own LLMs (`search_knowledge_base`
       * embedding) log their own cost rows but do not return `costUsd`
       * from `CapabilityResult`, so they are not counted toward the
       * per-turn cap in this version. The runaway cases this guard targets
       * (reflect/orchestrator/tool loops that keep round-tripping the chat
       * LLM) are still fully covered. See `.context/orchestration/chat.md`.
       */
      let turnCostUsd = summariserCostUsd;

      // Whether any reasoning has streamed yet this turn, so the next tool-loop
      // iteration's reasoning starts on a new paragraph in the live panel.
      let reasoningStreamed = false;

      // Provider web searches this reply has run, across its tool-loop calls
      // and failed attempts: the agent's search limit is per reply.
      let searchesUsed = 0;

      let iteration = 0;
      while (iteration < MAX_TOOL_ITERATIONS) {
        iteration++;
        const iterationStartedAt = Date.now();

        // Emit thinking indicator before each LLM turn
        if (iteration === 1) {
          yield { type: 'status', message: 'Thinking...' };
        } else {
          yield { type: 'status', message: 'Processing tool results...' };
        }

        let assistantText = '';
        // Readable reasoning streamed this turn — display only, persisted on
        // the assistant message. Not the replayable blocks (`reasoning`).
        let reasoningSummary = '';
        const toolCalls = new Map<number, LlmToolCall>();
        // Thinking blocks from this turn, replayed on the assistant message the
        // tool loop appends — Anthropic requires them back unchanged.
        let reasoning: LlmReasoningBlock[] | undefined;
        let usage: LlmUsage | null = null;
        // Per-iteration, deliberately: the `done` event is emitted from inside
        // the terminal iteration, so this carries why the FINAL turn stopped —
        // which is the one whose text a consumer is about to parse.
        let finishReason: LlmFinishReason | undefined;

        // Runtime-narrow `agent.reasoningEffort` — the column is plain
        // TEXT in Postgres, so direct SQL writes / forked backup bundles
        // could leave a value outside the enum. The narrow drops unknown
        // strings to undefined so we never forward a phantom enum
        // member to the provider call (which would 400 on OpenAI).
        const narrowedReasoningEffort = narrowReasoningEffort(agent.reasoningEffort);

        const llmOptions = {
          model: resolvedModel,
          ...(agent.temperature !== null ? { temperature: agent.temperature } : {}),
          ...(agent.maxTokens !== null ? { maxTokens: agent.maxTokens } : {}),
          ...(narrowedReasoningEffort !== undefined
            ? { reasoningEffort: narrowedReasoningEffort }
            : {}),
          ...modelParamOptions(agent),
          ...(toolDefinitions.length > 0 ? { tools: toolDefinitions } : {}),
          // Only pin the forced tool on the first iteration — see forcedToolChoice above.
          ...(iteration === 1 && forcedToolChoice ? { toolChoice: forcedToolChoice } : {}),
          // Decided on the agent's bound tools, not the narrowed list: an agent
          // with tools never gets structured output, even on a turn a narrower
          // left with none (it would answer in JSON where chat text is expected).
          ...(responseFormat && boundToolCount === 0 ? { responseFormat } : {}),
          ...(request.signal ? { signal: request.signal } : {}),
        };

        // Stream with mid-stream retry: if the stream fails, try the
        // next fallback provider and re-emit content from scratch.
        let streamSucceeded = false;
        let streamRetries = 0;
        const MAX_STREAM_RETRIES = 2;
        // Captured before endLlmSpan so the post-stream logCost calls
        // (lines 746 and 769 below) can correlate cost rows with the
        // successful llm.call span. Empty strings under the no-op tracer.
        let llmTraceId = '';
        let llmSpanId = '';

        while (!streamSucceeded && streamRetries <= MAX_STREAM_RETRIES) {
          // `withSpanGenerator` activates the llm.call span as the OTEL
          // active context across yields, so any helper-`withSpan` calls
          // inside the stream body see it as their parent. Each retry
          // opens a fresh span (matching pre-refactor behaviour) — failed
          // attempts and the eventual successful attempt land as siblings
          // under chat.turn in OTLP backends.
          yield* withSpanGenerator(
            SPAN_LLM_CALL,
            {
              [GEN_AI_OPERATION_NAME]: 'chat',
              [GEN_AI_REQUEST_MODEL]: resolvedModel,
              [GEN_AI_SYSTEM]: currentProviderSlug,
              [SUNRISE_AGENT_ID]: agent.id,
              [SUNRISE_AGENT_SLUG]: agent.slug,
              [SUNRISE_CONVERSATION_ID]: conversation.id,
              [SUNRISE_TOOL_ITERATION]: iteration,
              ...(agent.temperature !== null
                ? { [GEN_AI_REQUEST_TEMPERATURE]: agent.temperature }
                : {}),
            },

            async function* (llmSpan: Span): AsyncGenerator<ChatEvent, void, unknown> {
              try {
                const stream = currentProvider.chatStream(
                  messages,
                  spendWebSearches(llmOptions, searchesUsed)
                );

                let toolCallIndex = 0;
                for await (const chunk of stream) {
                  if (chunk.type === 'text') {
                    if (toolCalls.size > 0) continue;
                    assistantText += chunk.content;
                    yield { type: 'content', delta: chunk.content };
                  } else if (chunk.type === 'reasoning') {
                    if (request.includeTrace) {
                      const separator = reasoningStreamed && !reasoningSummary ? '\n\n' : '';
                      yield { type: 'reasoning', delta: separator + chunk.text };
                      reasoningStreamed = true;
                    }
                    reasoningSummary += chunk.text;
                  } else if (chunk.type === 'tool_call') {
                    toolCalls.set(toolCallIndex++, chunk.toolCall);
                  } else if (chunk.type === 'done') {
                    usage = chunk.usage;
                    finishReason = chunk.finishReason;
                    reasoning = chunk.reasoning;
                  }
                }
                streamSucceeded = true;
                if (usage) {
                  setSpanAttributes(llmSpan, {
                    [GEN_AI_RESPONSE_MODEL]: resolvedModel,
                    [GEN_AI_USAGE_INPUT_TOKENS]: usage.inputTokens,
                    [GEN_AI_USAGE_OUTPUT_TOKENS]: usage.outputTokens,
                    [GEN_AI_USAGE_TOTAL_TOKENS]: usage.inputTokens + usage.outputTokens,
                  });
                }
                llmTraceId = llmSpan.traceId();
                llmSpanId = llmSpan.spanId();
                setSpanStatus(llmSpan, { code: 'ok' });
              } catch (streamErr) {
                streamRetries++;
                if (streamErr instanceof PrivacyRefusedError) {
                  refusedCallMessageCount = messages.length;
                }

                // Whatever the provider told us this failed call cost, record
                // it — before deciding what to do about the failure, so every
                // exit below is covered by one statement rather than each
                // remembering for itself.
                //
                // This used to live inside the request-fault branch, which
                // covered the truncation case (#593) and nothing else. The
                // other two exits are a real gap once any error carries usage:
                // the FAILOVER path would drop the first provider's spend and
                // then log only the fallback's, and the terminal path would
                // drop it entirely. Both are the same mistake #592 describes,
                // one branch over.
                //
                // Today only the truncation guards populate `usage`, and both
                // are request faults — so this is structural rather than a
                // behaviour change, and no test can observe the difference
                // without a fixture that invents such an error. It is here
                // because `ProviderError.usage` is documented as something
                // "callers that log cost should fold in on their error paths",
                // and the next adapter to attach it should not have to know
                // that only one of three paths was listening.
                if (streamErr instanceof ProviderError && streamErr.usage) {
                  const errUsage = streamErr.usage;
                  searchesUsed += errUsage.webSearchRequests ?? 0;
                  turnCostUsd += calculateCost(
                    resolvedModel,
                    errUsage.inputTokens,
                    errUsage.outputTokens,
                    errUsage
                  ).totalCostUsd;
                  void logCost({
                    agentId: agent.id,
                    conversationId: conversation.id,
                    userId: userIdForUserRef(request.userId),
                    model: resolvedModel,
                    provider: resolvedProviderSlug ?? resolvedBinding.providerSlug,
                    ownKey: usesOrgOwnKey(currentProvider),
                    inputTokens: errUsage.inputTokens,
                    outputTokens: errUsage.outputTokens,
                    cacheReadTokens: errUsage.cacheReadTokens,
                    cacheWriteTokens: errUsage.cacheWriteTokens,
                    serviceTier: errUsage.serviceTier,
                    webSearchRequests: errUsage.webSearchRequests,
                    codeExecution: errUsage.codeExecution,
                    operation: CostOperation.CHAT,
                    // Read off the span directly: `llmTraceId`/`llmSpanId` are
                    // only assigned on the success path below, so they are
                    // still '' here — and `logCost` drops falsy ids, leaving
                    // the most expensive turn shape unjoinable to the very
                    // error span an operator is looking at.
                    traceId: llmSpan.traceId(),
                    spanId: llmSpan.spanId(),
                    ...(request.costLogMetadata ? { metadata: request.costLogMetadata } : {}),
                  });
                }

                // A fault in the REQUEST, not in the provider. Every provider
                // will reject it identically — the token cap and the schema
                // travel with the agent config, not with the endpoint — so
                // failing over just buys the same failure at another vendor's
                // price, and the visitor watches content stream in and get
                // wiped by a `content_reset` for each attempt.
                //
                // Not keyed on `retriable`: `toProviderError` marks every 4xx
                // non-retriable, and failing over on a 401 from a provider
                // with a stale key is exactly what a fallback is FOR. The
                // question is whether the error is about the provider's
                // health or about what we asked it for.
                //
                // Recording a breaker failure would be worse than the wasted
                // call. The breaker exists to route around a sick provider;
                // one agent's `maxTokens` being too low is not evidence about
                // provider health, and at `failureThreshold: 5` a couple of
                // bad turns would open it for every other agent on that slug.
                // A spend cap refusing a paid provider is a request fault too,
                // but one a LOCAL fallback can still serve, since the caps
                // never refuse a local call; it goes on to failover below,
                // which passes over every paid candidate the caps refuse.
                const capRefused = streamErr instanceof SpendCapExceededError;
                if (isRequestFault(streamErr) && !capRefused) {
                  setSpanStatus(llmSpan, { code: 'error', message: streamErr.message });
                  // Discard what was streamed. A structured extraction only
                  // trips this after yielding the fragment of JSON it managed
                  // before the cap — unusable on its own, and the turn is
                  // about to persist an error marker instead. Without this the
                  // live view keeps the fragment while a reload shows "[An
                  // error occurred...]", so the two disagree about what
                  // happened. Same event the failover path uses to wipe a
                  // partial response, different reason.
                  yield { type: 'content_reset', reason: 'request_fault' };
                  // Cost for this turn was already recorded above, on the way
                  // into the catch — a truncation is a full cap's worth of
                  // output, the most expensive shape a turn has, and the `done`
                  // chunk that would normally carry usage never arrives.
                  throw streamErr;
                }

                // An abort is checked BEFORE the breaker hears anything, and
                // deliberately so. The client hung up — pressed stop, closed
                // the tab, navigated away mid-answer. That is a statement
                // about the reader, not about the provider, and the breaker
                // exists to route around a provider that is unwell.
                //
                // Recorded as a failure it is worse than noise: at
                // `failureThreshold: 5`, five cancelled streams open the
                // circuit for that provider slug — for every agent using it,
                // not just this one. A visitor who changes their mind five
                // times can take a healthy provider offline for everybody.
                // Same reasoning the request-fault branch above spells out for
                // truncations; a cancellation is even further from evidence of
                // ill health.
                //
                // Throw so `withSpanGenerator` records the exception on the
                // span and it propagates to the outer try/catch in `runInner`.
                if (isClientAbort(streamErr, request.signal)) {
                  setSpanStatus(llmSpan, {
                    code: 'error',
                    message: streamErr instanceof Error ? streamErr.message : 'stream aborted',
                  });
                  throw streamErr;
                }

                // A reached cap says nothing about the provider's health.
                if (!capRefused) getBreaker(currentBreakerKey).recordFailure();

                // Pick the next fallback BEFORE telling the client a retry is
                // coming (§120 t-744 review). A candidate whose credential's
                // breaker is open, that cannot be built, or that this turn has
                // already used is skipped and the next one tried, as
                // getProviderWithFallbacks does — one unusable fallback must not
                // end a turn a later fallback could serve, and the provider that
                // just failed (it may sit in the fallback list too, when it was
                // the one getProviderWithFallbacks chose) must not be retried.
                let next: { slug: string; provider: LlmProvider; breakerKey: string } | null = null;
                // Set when a spend cap passes over a paid candidate: if nothing
                // is left, the cap is why the turn ends.
                let capRefusal: SpendCapExceededError | null = capRefused ? streamErr : null;
                if (streamRetries <= MAX_STREAM_RETRIES) {
                  // A fallback without a recorded provenance is still gated AS a
                  // fallback, as getProviderWithFallbacks gates one.
                  const fallbackOrigin = fallbackCallContext(
                    resolvedBinding.provenance,
                    resolvedBinding.providerSlug
                  ) ?? { unrecordedFallbackOf: resolvedBinding.providerSlug };
                  while (!next && remainingFallbacks.length > 0) {
                    const candidate = remainingFallbacks.shift()!;
                    if (triedSlugs.has(candidate)) continue;
                    triedSlugs.add(candidate);
                    try {
                      const acquired = await getProviderIfBreakerClosed(candidate, fallbackOrigin);
                      const refusal = acquired
                        ? await spendCapRefusal(candidate, acquired.provider.isLocal === true, {
                            ownKey: usesOrgOwnKey(acquired.provider),
                            // The fallback is sent the bound model (t-1224).
                            model: resolvedModel,
                          })
                        : null;
                      if (refusal) {
                        capRefusal = refusal;
                        log.warn('Skipping fallback provider — the spend gate refuses it', {
                          agentSlug: request.agentSlug,
                          provider: candidate,
                          cap: refusal.cap,
                        });
                      } else if (acquired) {
                        next = { slug: candidate, ...acquired };
                      } else {
                        log.warn('Skipping fallback provider — circuit breaker open', {
                          agentSlug: request.agentSlug,
                          provider: candidate,
                        });
                      }
                    } catch (loadErr) {
                      log.warn('Skipping fallback provider — not available', {
                        agentSlug: request.agentSlug,
                        provider: candidate,
                        error: loadErr instanceof Error ? loadErr.message : String(loadErr),
                      });
                    }
                  }
                }
                if (!next) {
                  log.error('Stream failed, no more fallback providers', streamErr, {
                    agentSlug: request.agentSlug,
                    userId: request.userId,
                    conversationId,
                    provider: currentProviderSlug,
                    retries: streamRetries,
                  });
                  setSpanStatus(llmSpan, {
                    code: 'error',
                    message: streamErr instanceof Error ? streamErr.message : 'stream failed',
                  });
                  if (capRefusal) {
                    // The turn ends on the cap, as the request-fault branch
                    // ends one: what was streamed is discarded, and the outer
                    // catch persists the error marker and sends the webhook.
                    yield { type: 'content_reset', reason: 'request_fault' };
                    throw capRefusal;
                  }
                  throw streamErr;
                }
                const nextSlug = next.slug;

                log.warn('Stream failed, retrying with fallback provider', {
                  agentSlug: request.agentSlug,
                  userId: request.userId,
                  conversationId,
                  failedProvider: currentProviderSlug,
                  nextProvider: nextSlug,
                  error: streamErr instanceof Error ? streamErr.message : String(streamErr),
                });

                // Record the failover on the failed span so the OTEL trace
                // shows which provider was tried next. The inner returns
                // normally (we don't throw) so the helper won't auto-record
                // the exception — call `recordSpanException` explicitly so
                // OTLP backends still see the failure on the failed-attempt
                // span.
                setSpanAttributes(llmSpan, {
                  [SUNRISE_PROVIDER_FAILOVER_FROM]: currentProviderSlug,
                  [SUNRISE_PROVIDER_FAILOVER_TO]: nextSlug,
                });
                setSpanStatus(llmSpan, {
                  code: 'error',
                  message: streamErr instanceof Error ? streamErr.message : 'stream failed',
                });
                recordSpanException(llmSpan, streamErr);

                yield {
                  type: 'warning',
                  code: 'provider_retry',
                  message: `Retrying with fallback provider...`,
                };

                // Signal client to discard any content deltas received so far —
                // a fallback provider retry is about to start from scratch.
                yield { type: 'content_reset', reason: 'provider_fallback' };

                // Reset accumulated content for the retry
                assistantText = '';
                reasoningSummary = '';
                // The client clears its reasoning panel on `content_reset` too.
                reasoningStreamed = false;
                toolCalls.clear();
                reasoning = undefined;
                usage = null;
                // Reset with its siblings. Not reachable via the two in-repo
                // adapters — both yield `done` as their final statement, so a
                // throw after it cannot happen — but `LlmProvider` is a
                // supported fork seam, and a fork adapter that threw after
                // yielding `done` would leave a stale `'length'` here. The
                // fallback provider then completes normally and the `done`
                // event tells every consumer that a complete answer was
                // truncated.
                finishReason = undefined;

                currentProvider = next.provider;
                currentProviderSlug = nextSlug;
                resolvedProviderSlug = nextSlug;
                currentBreakerKey = next.breakerKey;
                resolvedBreakerKey = currentBreakerKey;
              }
            },
            { manualStatus: true }
          );
        }

        // The web searches the provider ran itself this iteration go in the
        // turn's trace beside the capabilities it dispatched.
        for (const trace of providerToolTraces(reasoning)) {
          turnToolCalls.push(trace);
          if (request.includeTrace) {
            yield {
              type: 'capability_result',
              capabilitySlug: trace.slug,
              result: { success: trace.success, preview: trace.resultPreview ?? null },
              trace,
            };
          }
        }

        if (toolCalls.size === 0) {
          // Output guard — scan BEFORE persisting the message. If the
          // guard blocks, the response must not be saved to the
          // conversation (the user never sees it via SSE).
          if (assistantText.length > 0) {
            // The messages this iteration sent: an identifier they carried
            // (the user's own email, a tool result's phone number) is not a
            // leak when the reply repeats it.
            // The admin's ignored types govern both the privacy layer and this
            // check. Unreadable settings: nothing ignored, the stricter reading.
            const ignoredEntityTypes = await getOrchestrationSettings().then(
              (settings) => settings.privacyIgnoredEntityTypes,
              () => []
            );
            const outputScan = await scanOutput(
              assistantText,
              agent.topicBoundaries ?? [],
              messages,
              { ignoredEntityTypes }
            );
            if (outputScan.flagged) {
              log.warn('Output guard triggered', {
                agentSlug: request.agentSlug,
                conversationId: conversation.id,
                topicMatches: outputScan.topicMatches,
                builtInMatches: outputScan.builtInMatches,
              });

              // Agent-level override takes precedence over global setting
              let outputMode: string = agent.outputGuardMode ?? 'log_only';
              if (!agent.outputGuardMode) {
                try {
                  const settings = await getOrchestrationSettings();
                  outputMode = settings.outputGuardMode ?? 'none';
                } catch {
                  logger.warn(
                    'Failed to load orchestration settings for output guard mode, falling back to log_only'
                  );
                }
              }

              // Raise to the strictest registered floor for this turn (no-op when none).
              outputMode = applyGuardFloor('output', outputMode, guardFloors);

              // Post-detection observation (fire-and-forget; before the block
              // short-circuit so a `block` outcome is still observed).
              emitGuardEvent(guardEventContext, 'output', outputMode);

              if (outputMode === 'block') {
                yield await endWithError(
                  'output_blocked',
                  'Response blocked by content policy. Please rephrase your question.'
                );
                return;
              }
              if (outputMode === 'warn_and_continue') {
                yield {
                  type: 'warning',
                  code: 'output_flagged',
                  message: 'The response was flagged for review.',
                };
              }
            }

            // Citation guard — only meaningful on the terminal turn,
            // because citations accumulate across the tool loop and the
            // model only emits `[N]` markers once it has consumed the
            // augmented tool results. Scan is a no-op when no
            // citations were produced this turn.
            const citationScan = scanCitations(assistantText, citations);
            if (citationScan.flagged) {
              log.warn('Citation guard triggered', {
                agentSlug: request.agentSlug,
                conversationId: conversation.id,
                underCited: citationScan.underCited,
                hallucinatedMarkers: citationScan.hallucinatedMarkers,
                citationCount: citations.length,
              });

              let citationMode: string = agent.citationGuardMode ?? 'log_only';
              if (!agent.citationGuardMode) {
                try {
                  const settings = await getOrchestrationSettings();
                  citationMode = settings.citationGuardMode ?? 'log_only';
                } catch {
                  logger.warn(
                    'Failed to load orchestration settings for citation guard mode, falling back to log_only'
                  );
                }
              }

              // Raise to the strictest registered floor for this turn (no-op when none).
              citationMode = applyGuardFloor('citation', citationMode, guardFloors);

              // Post-detection observation (fire-and-forget; before the block
              // short-circuit so a `block` outcome is still observed).
              emitGuardEvent(guardEventContext, 'citation', citationMode);

              if (citationMode === 'block') {
                yield await endWithError(
                  'citation_required',
                  citationScan.underCited
                    ? 'Response was blocked because it did not cite any of the retrieved sources.'
                    : 'Response was blocked because it referenced sources that do not exist.'
                );
                return;
              }
              if (citationMode === 'warn_and_continue') {
                yield {
                  type: 'warning',
                  code: citationScan.underCited ? 'citation_missing' : 'citation_hallucinated',
                  message: citationScan.underCited
                    ? 'The response did not cite any retrieved sources.'
                    : `The response referenced sources that were not retrieved (${citationScan.hallucinatedMarkers.join(', ')}).`,
                };
              }
            }
          }
        }

        // Persist assistant message AFTER output guard (blocked responses
        // are never saved). Tool-call turns also persist here so the
        // conversation history is complete for the next LLM iteration —
        // including reasoning-model turns that emit only `tool_calls`
        // with no text. Without persisting the tool_calls envelope on
        // those turns, the following `tool` rows are orphaned and
        // OpenAI rejects the next history rebuild with HTTP 400.
        // Citations are only attached to the terminal turn (no tool calls
        // pending) — they describe the sources the LLM cited in its final
        // text, so interim tool-call turns don't carry them.
        if (assistantText.length > 0 || toolCalls.size > 0) {
          const isTerminalTurn = toolCalls.size === 0;
          const assistantMetadata: MessageMetadata = {};
          const assistantProvenance: MessageProvenance = {};
          // Persist the tool_calls envelope so the next turn's history
          // rebuild can hand them back to the LLM. Required for OpenAI's
          // tool-message ordering invariant; harmless for Anthropic.
          if (toolCalls.size > 0) {
            assistantMetadata.toolCalls = [...toolCalls.values()].map((tc) => ({
              id: tc.id,
              name: tc.name,
              arguments: tc.arguments,
            }));
          }
          // TS narrows `usage` (a closure-captured `let`) to its initial
          // `null` value at this point because the closure mutation inside
          // `withSpanGenerator` isn't visible to flow analysis. The cast
          // restores the declared union shape so the `if` guard works.
          const finalUsage = usage as LlmUsage | null;
          if (finalUsage) {
            assistantMetadata.tokenUsage = {
              inputTokens: finalUsage.inputTokens,
              outputTokens: finalUsage.outputTokens,
              totalTokens: finalUsage.inputTokens + finalUsage.outputTokens,
            };
            assistantMetadata.costUsd = calculateCost(
              resolvedModel,
              finalUsage.inputTokens,
              finalUsage.outputTokens,
              finalUsage
            ).totalCostUsd;
          }
          assistantMetadata.latencyMs = Date.now() - iterationStartedAt;
          if (reasoningSummary.length > 0) assistantMetadata.reasoningSummary = reasoningSummary;
          if (isTerminalTurn && citations.length > 0) {
            assistantProvenance.citations = citations;
          }
          // Per-capability dispatch diagnostics on the terminal assistant
          // message. Always-on — audit substrate is not an admin-only
          // debug toggle. `includeTrace` still controls whether the SSE
          // event surface streams the trace live, but the persisted
          // record is unconditional.
          if (isTerminalTurn && turnToolCalls.length > 0) {
            // Fitted to what the schema reads back, or the whole provenance
            // is lost on read.
            assistantProvenance.capabilityCalls = fitToolCallTraces(
              turnToolCalls,
              MAX_PROVENANCE_CAPABILITY_CALLS
            );
          }
          // Snapshot workflow provenance from the LAST synchronously-
          // completed `run_workflow` capability call in this turn. The
          // scalar pin (`workflowExecutionId`, `workflowVersionId`)
          // attributes the message to the execution row; the
          // `workflowSources` array carries the terminal step's source
          // attributions for the audit bundle. Failure is non-fatal —
          // a missing row or malformed trace simply omits the snapshot.
          let assistantWorkflowExecutionId: string | undefined;
          let assistantWorkflowVersionId: string | undefined;
          if (isTerminalTurn && turnWorkflowExecutionIds.length > 0) {
            const lastExecId = turnWorkflowExecutionIds[turnWorkflowExecutionIds.length - 1];
            const snapshot = await this.snapshotWorkflowProvenance(lastExecId);
            if (snapshot) {
              assistantWorkflowExecutionId = snapshot.executionId;
              if (snapshot.versionId) assistantWorkflowVersionId = snapshot.versionId;
              if (snapshot.sources.length > 0) {
                assistantProvenance.workflowSources = snapshot.sources;
              }
            }
          }
          // Surface every model that ran on this turn — not just the
          // main LLM. Embeddings (per `search_knowledge_base` call) and
          // the rolling summariser get aggregated here so the cost
          // strip can render them alongside the persisted modelId scalar.
          if (isTerminalTurn) {
            const sideEffects = aggregateSideEffectModels(
              turnToolCalls.map((t) => t.sideEffectModel),
              summarizerSideEffect
            );
            if (sideEffects.length > 0) {
              assistantMetadata.sideEffectModels = sideEffects;
            }
            // What the privacy layer counted across the turn's calls (§127).
            // Counts only; absent when it scanned none.
            Object.assign(assistantMetadata, privacyField(privacyScope));
          }
          const assistantMsg = await persistTurnRow({
            conversationId: conversation.id,
            role: 'assistant',
            content: assistantText,
            agentVersionId,
            modelId: resolvedModel,
            providerSlug: currentProviderSlug,
            ...(assistantWorkflowExecutionId
              ? { workflowExecutionId: assistantWorkflowExecutionId }
              : {}),
            ...(assistantWorkflowVersionId
              ? { workflowVersionId: assistantWorkflowVersionId }
              : {}),
            ...(Object.keys(assistantMetadata).length > 0 ? { metadata: assistantMetadata } : {}),
            ...(Object.keys(assistantProvenance).length > 0
              ? { provenance: assistantProvenance }
              : {}),
          });
          // Queue async embedding for semantic search (non-blocking)
          queueMessageEmbedding(assistantMsg.id, assistantText, {
            agentId: agent.id,
            conversationId: conversation.id,
            // Same turn, same payer: without this the turn's chat row is
            // attributed and its embedding row is not, and the subject's
            // export shows one but not the other.
            userId: userIdForUserRef(request.userId),
          });
          emitHookEvent('message.created', {
            conversationId: conversation.id,
            messageId: assistantMsg.id,
            agentSlug: request.agentSlug,
            agentId: agent.id,
            ...conversationOwner(request.userId),
            role: 'assistant',
          });

          // Mirror to evaluation log only on the terminal turn — interim
          // tool-call turns are stage directions, not the final answer.
          // Citations are snapshotted onto the log's metadata so the
          // judge sees what the answerer cited at this point in time.
          if (isTerminalTurn) {
            await this.writeEvaluationLog({
              contextType: request.contextType,
              contextId: request.contextId,
              userId: request.userId,
              eventType: 'ai_response',
              content: assistantText,
              messageId: assistantMsg.id,
              ...((): {
                tokenUsage?: { inputTokens: number; outputTokens: number; totalTokens: number };
              } => {
                const u = usage as LlmUsage | null;
                if (!u) return {};
                return {
                  tokenUsage: {
                    inputTokens: u.inputTokens,
                    outputTokens: u.outputTokens,
                    totalTokens: u.inputTokens + u.outputTokens,
                  },
                };
              })(),
              ...(citations.length > 0 ? { metadata: { citations } } : {}),
            });
          }
        }

        if (toolCalls.size === 0) {
          // Cast re-bind: see comment above the assistantMetadata block.
          const u = usage as LlmUsage | null;
          if (u) {
            // Update the per-turn running total BEFORE the
            // fire-and-forget DB write so the check below never depends
            // on a successful logCost. Terminal turn: no further
            // iteration, so even a breach here is informational — we're
            // already returning. We still increment so trace + emitted
            // metadata reflect the true turn cost.
            turnCostUsd += calculateCost(
              resolvedModel,
              u.inputTokens,
              u.outputTokens,
              u
            ).totalCostUsd;
            void logCost({
              agentId: agent.id,
              conversationId: conversation.id,
              userId: userIdForUserRef(request.userId),
              model: resolvedModel,
              provider: resolvedProviderSlug ?? resolvedBinding.providerSlug,
              ownKey: usesOrgOwnKey(currentProvider),
              inputTokens: u.inputTokens,
              outputTokens: u.outputTokens,
              cacheReadTokens: u.cacheReadTokens,
              cacheWriteTokens: u.cacheWriteTokens,
              serviceTier: u.serviceTier,
              webSearchRequests: u.webSearchRequests,
              codeExecution: u.codeExecution,
              operation: CostOperation.CHAT,
              traceId: llmTraceId,
              spanId: llmSpanId,
              ...(request.costLogMetadata ? { metadata: request.costLogMetadata } : {}),
            });
          }

          // The provider that served the turn — see `currentBreakerKey`.
          getBreaker(currentBreakerKey).recordSuccess();
          if (citations.length > 0) {
            yield { type: 'citations', citations };
          }

          // Per-turn cap — terminal-turn surface.
          //
          // The mid-loop cap (further down) hard-stops the tool loop
          // before another iteration costs more. On terminal turns the
          // LLM stream has already completed; we know the cost only
          // after `usage` arrives, so there is nothing left to abort.
          // We still emit `budget_exceeded_per_turn` so the user sees
          // the cap was breached and can raise it (or pick a cheaper
          // model) — without that signal the cap silently does nothing
          // on chats that resolve in a single iteration, which is the
          // common case for Q&A-shaped advisor agents.
          //
          // Order matters: cap must be emitted BEFORE `done`. The UI's
          // `done` handler `return`s from the SSE read loop (anything
          // after it is dropped client-side); the cap handler is
          // designed to set the error panel and fall through, letting
          // `done` follow to update the message's cost / tokenUsage
          // strip. Both events land; the assistant message shows the
          // answer + cost, and the cap panel surfaces underneath.
          const terminalCap = await resolvePerTurnCap();
          if (terminalCap !== undefined && turnCostUsd > terminalCap) {
            log.warn('Chat per-turn cap exceeded on terminal turn', {
              agentId: agent.id,
              agentSlug: agent.slug,
              conversationId: conversation.id,
              iteration,
              turnCostUsd,
              maxCostPerTurnUsd: terminalCap,
            });
            void dispatchWebhookEvent('chat_budget_exceeded_per_turn', {
              agentId: agent.id,
              agentSlug: agent.slug,
              conversationId: conversation.id,
              ...conversationOwner(request.userId),
              usedUsd: turnCostUsd,
              limitUsd: terminalCap,
              iteration,
            });
            yield {
              type: 'budget_exceeded_per_turn',
              code: 'budget_exceeded_per_turn',
              message: `This response cost $${turnCostUsd.toFixed(4)}, which exceeded the agent's per-turn cost limit of $${terminalCap.toFixed(4)}. The answer was delivered because the LLM stream completed in a single iteration; ask an admin to raise the cap or pick a cheaper model.`,
              usedUsd: turnCostUsd,
              limitUsd: terminalCap,
            };
          }

          yield buildDoneEvent(
            resolvedModel,
            u,
            resolvedProviderSlug,
            request.includeTrace ? initialBreakdown : undefined,
            aggregateSideEffectModels(
              turnToolCalls.map((t) => t.sideEffectModel),
              summarizerSideEffect
            ),
            finishReason
          );
          return;
        }

        // Tool call path — log cost for this LLM turn, update the
        // per-turn running total, then re-check both the per-turn cap
        // and the monthly budget before dispatching tools (which will
        // trigger another LLM turn that costs more).
        const turnUsage = usage as LlmUsage | null;
        if (turnUsage) {
          searchesUsed += turnUsage.webSearchRequests ?? 0;
          // Increment the in-process running total BEFORE the
          // fire-and-forget logCost — the per-turn check below must
          // never depend on a successful DB write.
          turnCostUsd += calculateCost(
            resolvedModel,
            turnUsage.inputTokens,
            turnUsage.outputTokens,
            turnUsage
          ).totalCostUsd;
          void logCost({
            agentId: agent.id,
            conversationId: conversation.id,
            userId: userIdForUserRef(request.userId),
            model: resolvedModel,
            provider: resolvedProviderSlug ?? resolvedBinding.providerSlug,
            ownKey: usesOrgOwnKey(currentProvider),
            inputTokens: turnUsage.inputTokens,
            outputTokens: turnUsage.outputTokens,
            cacheReadTokens: turnUsage.cacheReadTokens,
            cacheWriteTokens: turnUsage.cacheWriteTokens,
            serviceTier: turnUsage.serviceTier,
            webSearchRequests: turnUsage.webSearchRequests,
            codeExecution: turnUsage.codeExecution,
            operation: CostOperation.CHAT,
            traceId: llmTraceId,
            spanId: llmSpanId,
            ...(request.costLogMetadata ? { metadata: request.costLogMetadata } : {}),
          });
        }

        // Per-turn cap — improvement #39 runaway-loop guard.
        //
        // Fires when the running per-turn LLM cost crosses the agent's
        // (or settings-default) cap. Hard-stop: emit the discrete
        // `budget_exceeded_per_turn` SSE event, persist whatever the
        // LLM streamed so far as a partial assistant message with
        // `endedReason: 'budget_exceeded'`, fire the
        // `chat.budget_exceeded_per_turn` webhook, and return without
        // dispatching the requested tools.
        //
        // The in-flight LLM stream is already complete here (we only
        // know cost AFTER the stream returns token usage), so "hard
        // stop" practically means "no more iterations" — the next
        // tool dispatch + LLM round-trip is skipped. Tools that were
        // already requested in this iteration are NOT dispatched.
        const turnCap = await resolvePerTurnCap();
        if (turnCap !== undefined && turnCostUsd > turnCap) {
          const userMessage = `This response stopped early to stay within the agent's per-turn cost limit ($${turnCap.toFixed(4)}). Try a more specific question or break the request into smaller steps.`;
          log.warn('Chat per-turn cap exceeded — aborting tool loop', {
            agentId: agent.id,
            agentSlug: agent.slug,
            conversationId: conversation.id,
            iteration,
            turnCostUsd,
            maxCostPerTurnUsd: turnCap,
          });
          // Persist the partial assistant message so a reload renders
          // what was streamed plus the cap-breach marker. assistantText
          // is whatever the LLM emitted before this iteration's tool
          // call request; it may be empty for tool-first responses,
          // which is fine — the metadata marker is the load-bearing
          // bit for replay.
          await persistTurnRow({
            conversationId: conversation.id,
            role: 'assistant',
            content: assistantText,
            agentVersionId,
            modelId: resolvedModel,
            providerSlug: resolvedProviderSlug ?? resolvedBinding.providerSlug,
            metadata: {
              ...privacyField(privacyScope),
              endedReason: 'budget_exceeded',
              budgetExceededDetail: {
                usedUsd: turnCostUsd,
                limitUsd: turnCap,
              },
              ...(turnUsage
                ? {
                    tokenUsage: {
                      inputTokens: turnUsage.inputTokens,
                      outputTokens: turnUsage.outputTokens,
                      totalTokens: turnUsage.inputTokens + turnUsage.outputTokens,
                    },
                  }
                : {}),
              costUsd: turnCostUsd,
            },
          });
          void dispatchWebhookEvent('chat_budget_exceeded_per_turn', {
            agentId: agent.id,
            agentSlug: agent.slug,
            conversationId: conversation.id,
            ...conversationOwner(request.userId),
            usedUsd: turnCostUsd,
            limitUsd: turnCap,
            iteration,
          });
          yield {
            type: 'budget_exceeded_per_turn',
            code: 'budget_exceeded_per_turn',
            message: userMessage,
            usedUsd: turnCostUsd,
            limitUsd: turnCap,
          };
          return;
        }

        // Re-check budget before the next tool-loop iteration (locked to
        // prevent TOCTOU overruns when concurrent requests hit the same agent).
        const midBudget = await withAgentBudgetLock(agent.id, () => checkBudget(agent.id));
        budgetNotice = { agent, budget: midBudget };
        // As before the turn, a turn on the org's own key goes on unless its
        // agent's cap is reached.
        const midOnOwnKey = usesOrgOwnKey(currentProvider);
        if (!midBudget.withinBudget && (midBudget.agentCapExceeded || !midOnOwnKey)) {
          const refusal = budgetRefusal(midBudget, { ownKey: midOnOwnKey });
          // Held, as before the turn, while the turn is on a local provider.
          if (currentProvider.isLocal) {
            hold.cap = refusal.cap;
            hold.agentCapReached = midBudget.agentCapExceeded === true;
          } else {
            notifyBudgetExceeded({
              agent,
              budget: midBudget,
              cap: refusal.cap,
              request,
              conversationId,
            });
            yield await endWithError(refusal.code, refusal.message);
            return;
          }
        }

        // Tool call path — dispatch all tool calls from this turn.
        const toolCallArray = [...toolCalls.values()];
        const dispatchContext = {
          userId: request.userId,
          agentId: agent.id,
          conversationId: conversation.id,
          ...(request.entityContext ? { entityContext: request.entityContext } : {}),
          // A HINT, never authority: `ChatRequest.scope` arrives from an
          // untrusted consumer request body. Capabilities still receive it.
          ...hintScope(request.scope),
          // Evaluation tags, so a tool dispatched during an evaluation CHAT
          // turn is attributable like one dispatched from a workflow step.
          // This handler already threads `request.costLogMetadata` into its own
          // four `logCost` calls; only the dispatch context dropped it, so
          // `run-cases/agent-case.ts` produced subject rows tagged for the LLM
          // spend and untagged for every tool it called.
          //
          // No `stepId` here — a chat turn is not a workflow step. The
          // dispatcher merges this under its own `slug`/`success` regardless
          // (#600).
          ...(request.costLogMetadata ? { costLogMetadata: request.costLogMetadata } : {}),
          // The person this turn is for, so a workflow `run_workflow` starts is
          // narrowed for them too (t-1266). Same fields the turn's own
          // narrowing used above.
          toolNarrowing: {
            userId: request.userId,
            ...(isEmbedUserId(request.userId) ? { embedVisitorId: request.userId } : {}),
            conversationId: conversation.id,
            ...(request.contextType !== undefined ? { contextType: request.contextType } : {}),
            ...(request.contextId !== undefined ? { contextId: request.contextId } : {}),
            ...(request.scope ? { scope: request.scope } : {}),
            startedBy: { agentId: agent.id, agentSlug: agent.slug },
          },
        };

        if (toolCallArray.length === 1) {
          // Single tool call — preserve original event format for
          // backward compatibility with existing SSE consumers.
          const tc = toolCallArray[0];

          // Refuse a tool the agent never advertised, then skip one that has
          // failed too many times consecutively. Both produce the same shape:
          // a refusal result that is persisted, mirrored to the eval log, and
          // pushed onto `messages` as an assistant+tool pair. That pairing is
          // mandatory — an assistant toolCall with no matching tool result
          // makes the NEXT provider call 400.
          const failCount = toolFailureCounts.get(tc.name) ?? 0;
          const refusal = !advertisedToolNames.has(tc.name)
            ? {
                code: 'tool_not_advertised',
                message: `Tool '${tc.name}' is not available to this agent`,
                logMessage: 'Refusing tool not advertised to this agent',
              }
            : failCount >= TOOL_FAILURE_THRESHOLD
              ? {
                  code: 'tool_unavailable',
                  message: `Tool '${tc.name}' is temporarily unavailable after ${failCount} consecutive failures`,
                  logMessage: 'Skipping tool after repeated failures',
                }
              : null;

          if (refusal) {
            log.warn(refusal.logMessage, {
              tool: tc.name,
              failures: failCount,
            });
            // Tell the caller. Without this the turn simply carries on with the
            // tool silently not run — the UI shows an answer produced without
            // the data the model asked for, and nothing says so. The parallel
            // branch below reports refusals through its `capability_results`
            // frame; this one had no frame at all.
            yield {
              type: 'warning',
              code: refusal.code,
              message: refusal.message,
            };
            // Audit only the not-advertised case. A name outside the advertised
            // set is a hallucination or an injected tool call, which is a
            // security signal worth a subscribable event. `tool_unavailable` is
            // the failure-threshold breaker doing its job — operational, and
            // already in the logs.
            if (refusal.code === 'tool_not_advertised') {
              emitHookEvent('capability.refused_not_advertised', {
                conversationId: conversation.id,
                agentId: agent.id,
                agentSlug: agent.slug,
                ...conversationOwner(request.userId),
                toolName: tc.name,
                advertised: [...advertisedToolNames],
              });
            }
            const unavailableResult = {
              success: false,
              error: {
                code: refusal.code,
                message: refusal.message,
              },
            };
            const storedUnavailable = storedToolResult(tc.name, tc.arguments, unavailableResult);
            await persistTurnRow({
              conversationId: conversation.id,
              role: 'tool',
              content: JSON.stringify(storedUnavailable),
              capabilitySlug: tc.name,
              toolCallId: tc.id,
              metadata: {
                toolCall: { id: tc.id, name: tc.name, arguments: tc.arguments },
                result: storedUnavailable,
              },
            });
            // Mirror to evaluation log — record the call the LLM tried to make
            // and the unavailable error it received, so the transcript is whole.
            await this.writeEvaluationLog({
              contextType: request.contextType,
              contextId: request.contextId,
              userId: request.userId,
              eventType: 'capability_call',
              capabilitySlug: tc.name,
              inputData: tc.arguments,
            });
            await this.writeEvaluationLog({
              contextType: request.contextType,
              contextId: request.contextId,
              userId: request.userId,
              eventType: 'capability_result',
              capabilitySlug: tc.name,
              outputData: storedUnavailable,
            });
            messages = [
              ...messages,
              {
                role: 'assistant',
                content: assistantText,
                toolCalls: [tc],
                ...(reasoning ? { reasoning } : {}),
              },
              { role: 'tool', content: JSON.stringify(unavailableResult), toolCallId: tc.id },
            ];
            continue;
          }

          yield { type: 'status', message: `Executing ${tc.name}` };

          await this.writeEvaluationLog({
            contextType: request.contextType,
            contextId: request.contextId,
            userId: request.userId,
            eventType: 'capability_call',
            capabilitySlug: tc.name,
            inputData: tc.arguments,
          });

          const dispatchStart = Date.now();
          let result: Awaited<ReturnType<typeof capabilityDispatcher.dispatch>>;
          try {
            result = await withToolTimeout(
              capabilityDispatcher.dispatch(tc.name, tc.arguments, dispatchContext),
              TOOL_DISPATCH_TIMEOUT_MS,
              tc.name
            );
            // Reset failure count on success
            if (result.success) {
              toolFailureCounts.delete(tc.name);
            } else {
              toolFailureCounts.set(tc.name, failCount + 1);
            }
          } catch (toolErr) {
            toolFailureCounts.set(tc.name, failCount + 1);
            result = {
              success: false,
              error: {
                code: 'execution_error',
                message: toolErr instanceof Error ? toolErr.message : 'Capability execution failed',
              },
            };
          }

          // Augment with citation markers before emitting / persisting /
          // feeding back to the LLM. Citations from earlier iterations
          // accumulate in the turn-level array.
          const extracted = extractCitations(tc.name, result, nextCitationMarker);
          citations.push(...extracted.citations);
          nextCitationMarker = extracted.nextMarker;
          const augmentedResult = extracted.augmentedResult;

          const singleLatencyMs = Date.now() - dispatchStart;
          // Always build the trace — audit substrate is unconditional.
          // `includeTrace` still gates the live SSE surface below.
          const singleTrace = buildToolCallTrace(
            tc.name,
            tc.arguments,
            augmentedResult,
            singleLatencyMs
          );
          turnToolCalls.push(singleTrace);
          // If this was a synchronously-completed run_workflow, capture
          // the executionId so the terminal assistant message can pin
          // workflow provenance back to the execution row.
          const singleWfExecId = extractCompletedWorkflowExecutionId(tc.name, augmentedResult);
          if (singleWfExecId) turnWorkflowExecutionIds.push(singleWfExecId);

          yield {
            type: 'capability_result',
            capabilitySlug: tc.name,
            result: augmentedResult,
            ...(request.includeTrace ? { trace: singleTrace } : {}),
          };

          // The conversation keeps the capability's stored form (t-1265); the
          // model's tool message below keeps the full result.
          const storedSingle = storedToolResult(tc.name, tc.arguments, augmentedResult);
          await persistTurnRow({
            conversationId: conversation.id,
            role: 'tool',
            content: JSON.stringify(storedSingle),
            capabilitySlug: tc.name,
            toolCallId: tc.id,
            metadata: {
              toolCall: { id: tc.id, name: tc.name, arguments: tc.arguments },
              result: storedSingle,
            },
          });

          await this.writeEvaluationLog({
            contextType: request.contextType,
            contextId: request.contextId,
            userId: request.userId,
            eventType: 'capability_result',
            capabilitySlug: tc.name,
            outputData: storedSingle,
            executionTimeMs: singleLatencyMs,
          });

          if (request.contextType && request.contextId) {
            invalidateContext(request.contextType, request.contextId, {
              userId: request.userId,
            });
          }

          // run_workflow → pending approval: surface a card, persist a
          // synthetic assistant message carrying the marker so a reload
          // restores the pending state, then yield done. The user's
          // next action (approve / reject) advances the conversation
          // via a follow-up message; the LLM does not narrate here.
          const pendingApproval = extractPendingApproval(tc.name, augmentedResult);
          if (pendingApproval) {
            await persistTurnRow({
              conversationId: conversation.id,
              role: 'assistant',
              content: '',
              agentVersionId,
              modelId: resolvedModel,
              providerSlug: currentProviderSlug,
              // The turn ends here when the result says so, and then this
              // is its last assistant message.
              metadata: {
                pendingApproval,
                ...(result.skipFollowup ? privacyField(privacyScope) : {}),
              },
            });
            yield { type: 'approval_required', pendingApproval };
          }

          if (result.skipFollowup) {
            // The provider that served the turn — see `currentBreakerKey`.
            getBreaker(currentBreakerKey).recordSuccess();
            if (citations.length > 0) {
              yield { type: 'citations', citations };
            }
            yield buildDoneEvent(
              resolvedModel,
              usage,
              resolvedProviderSlug,
              request.includeTrace ? initialBreakdown : undefined,
              aggregateSideEffectModels(
                turnToolCalls.map((t) => t.sideEffectModel),
                summarizerSideEffect
              ),
              finishReason
            );
            return;
          }

          messages = [
            ...messages,
            {
              role: 'assistant',
              content: assistantText,
              toolCalls: [tc],
              ...(reasoning ? { reasoning } : {}),
            },
            { role: 'tool', content: JSON.stringify(augmentedResult), toolCallId: tc.id },
          ];
        } else {
          // Multiple tool calls — dispatch in parallel for performance.
          // Pre-filter tools that have exceeded the failure threshold.
          const dispatchable: typeof toolCallArray = [];
          const skippedResults: Array<{
            tc: (typeof toolCallArray)[0];
            result: { success: false; error: { code: string; message: string } };
          }> = [];

          for (const tc of toolCallArray) {
            const failCount = toolFailureCounts.get(tc.name) ?? 0;

            // Same two refusals as the single-call path above, in the same
            // order: a tool the agent never advertised never reaches the
            // dispatcher, then the repeated-failure circuit breaker.
            if (!advertisedToolNames.has(tc.name)) {
              log.warn('Refusing tool not advertised to this agent (parallel)', {
                tool: tc.name,
              });
              emitHookEvent('capability.refused_not_advertised', {
                conversationId: conversation.id,
                agentId: agent.id,
                agentSlug: agent.slug,
                ...conversationOwner(request.userId),
                toolName: tc.name,
                advertised: [...advertisedToolNames],
              });
              skippedResults.push({
                tc,
                result: {
                  success: false,
                  error: {
                    code: 'tool_not_advertised',
                    message: `Tool '${tc.name}' is not available to this agent`,
                  },
                },
              });
            } else if (failCount >= TOOL_FAILURE_THRESHOLD) {
              log.warn('Skipping tool after repeated failures (parallel)', {
                tool: tc.name,
                failures: failCount,
              });
              skippedResults.push({
                tc,
                result: {
                  success: false,
                  error: {
                    code: 'tool_unavailable',
                    message: `Tool '${tc.name}' is temporarily unavailable after ${failCount} consecutive failures`,
                  },
                },
              });
            } else {
              dispatchable.push(tc);
            }
          }

          // One warning per refusal, before the status frame. The refusals also
          // ride the later `capability_results` frame, but that carries the raw
          // result objects for the trace UI — `warning` is the channel a client
          // is expected to surface to the person, and the single-call path emits
          // the same codes, so the two paths stay symmetrical.
          for (const skipped of skippedResults) {
            yield {
              type: 'warning',
              code: skipped.result.error.code,
              message: skipped.result.error.message,
            };
          }

          const names = dispatchable.map((tc) => tc.name).join(', ');
          const skippedCount = skippedResults.length;
          const statusParts = [`Executing ${dispatchable.length} tools: ${names}`];
          if (skippedCount > 0) statusParts.push(`(${skippedCount} skipped)`);
          yield { type: 'status', message: statusParts.join(' ') };

          // Mirror capability_call events for the parallel batch (eval log).
          // Skipped tools also get a capability_call/result pair below.
          for (const tc of dispatchable) {
            await this.writeEvaluationLog({
              contextType: request.contextType,
              contextId: request.contextId,
              userId: request.userId,
              eventType: 'capability_call',
              capabilitySlug: tc.name,
              inputData: tc.arguments,
            });
          }

          const parallelDispatchStart = Date.now();
          const settled = await Promise.allSettled(
            dispatchable.map((tc) =>
              withToolTimeout(
                capabilityDispatcher.dispatch(tc.name, tc.arguments, dispatchContext),
                TOOL_DISPATCH_TIMEOUT_MS,
                tc.name
              )
            )
          );
          const parallelDispatchEndMs = Date.now() - parallelDispatchStart;

          const results: Array<{
            capabilitySlug: string;
            result: unknown;
            trace?: ToolCallTrace;
          }> = [];
          const toolResultMessages: LlmMessage[] = [];
          let anySkipFollowup = false;

          // Process skipped tools first
          for (const { tc, result } of skippedResults) {
            // Audit substrate is always-on; `includeTrace` only gates the
            // SSE event surface.
            const skippedTrace = buildToolCallTrace(tc.name, tc.arguments, result, 0);
            turnToolCalls.push(skippedTrace);
            const skippedWfExecId = extractCompletedWorkflowExecutionId(tc.name, result);
            if (skippedWfExecId) turnWorkflowExecutionIds.push(skippedWfExecId);
            results.push({
              capabilitySlug: tc.name,
              result,
              ...(request.includeTrace ? { trace: skippedTrace } : {}),
            });
            const storedSkipped = storedToolResult(tc.name, tc.arguments, result);
            await persistTurnRow({
              conversationId: conversation.id,
              role: 'tool',
              content: JSON.stringify(storedSkipped),
              capabilitySlug: tc.name,
              toolCallId: tc.id,
              metadata: {
                toolCall: { id: tc.id, name: tc.name, arguments: tc.arguments },
                result: storedSkipped,
              },
            });
            // Mirror to eval log: the LLM did request these, so record the
            // call + the unavailable result.
            await this.writeEvaluationLog({
              contextType: request.contextType,
              contextId: request.contextId,
              userId: request.userId,
              eventType: 'capability_call',
              capabilitySlug: tc.name,
              inputData: tc.arguments,
            });
            await this.writeEvaluationLog({
              contextType: request.contextType,
              contextId: request.contextId,
              userId: request.userId,
              eventType: 'capability_result',
              capabilitySlug: tc.name,
              outputData: storedSkipped,
            });
            toolResultMessages.push({
              role: 'tool',
              content: JSON.stringify(result),
              toolCallId: tc.id,
            });
          }

          for (let i = 0; i < dispatchable.length; i++) {
            const tc = dispatchable[i];
            const outcome = settled[i];
            const result =
              outcome.status === 'fulfilled'
                ? outcome.value
                : {
                    success: false,
                    error: {
                      code: 'execution_error',
                      message:
                        outcome.reason instanceof Error
                          ? outcome.reason.message
                          : 'Capability execution failed',
                    },
                  };

            // Track failures for backoff
            const prevFails = toolFailureCounts.get(tc.name) ?? 0;
            if (
              typeof result === 'object' &&
              result !== null &&
              'success' in result &&
              result.success
            ) {
              toolFailureCounts.delete(tc.name);
            } else {
              toolFailureCounts.set(tc.name, prevFails + 1);
            }

            // Augment with citation markers (no-op for non-citation tools).
            const extracted = extractCitations(tc.name, result, nextCitationMarker);
            citations.push(...extracted.citations);
            nextCitationMarker = extracted.nextMarker;
            const augmentedResult = extracted.augmentedResult;

            // Audit substrate is always-on; `includeTrace` only gates the
            // SSE event surface.
            const parallelTrace = buildToolCallTrace(
              tc.name,
              tc.arguments,
              augmentedResult,
              parallelDispatchEndMs
            );
            turnToolCalls.push(parallelTrace);
            const parallelWfExecId = extractCompletedWorkflowExecutionId(tc.name, augmentedResult);
            if (parallelWfExecId) turnWorkflowExecutionIds.push(parallelWfExecId);
            results.push({
              capabilitySlug: tc.name,
              result: augmentedResult,
              ...(request.includeTrace ? { trace: parallelTrace } : {}),
            });

            const storedParallel = storedToolResult(tc.name, tc.arguments, augmentedResult);
            await persistTurnRow({
              conversationId: conversation.id,
              role: 'tool',
              content: JSON.stringify(storedParallel),
              capabilitySlug: tc.name,
              toolCallId: tc.id,
              metadata: {
                toolCall: { id: tc.id, name: tc.name, arguments: tc.arguments },
                result: storedParallel,
              },
            });

            // Per-tool wall-clock isn't observable inside Promise.allSettled,
            // so we record the batch end-to-end time on every result. Useful
            // signal for "tool batch was slow"; not useful for per-tool perf.
            await this.writeEvaluationLog({
              contextType: request.contextType,
              contextId: request.contextId,
              userId: request.userId,
              eventType: 'capability_result',
              capabilitySlug: tc.name,
              outputData: storedParallel,
              executionTimeMs: parallelDispatchEndMs,
            });

            toolResultMessages.push({
              role: 'tool',
              content: JSON.stringify(augmentedResult),
              toolCallId: tc.id,
            });

            if (result.skipFollowup) anySkipFollowup = true;
          }

          yield { type: 'capability_results', results };

          if (request.contextType && request.contextId) {
            invalidateContext(request.contextType, request.contextId, {
              userId: request.userId,
            });
          }

          // Scan parallel results for any run_workflow pause. Each
          // gets its own synthetic assistant message + approval_required
          // event so the chat surface can render a card per pause. In
          // practice the LLM rarely emits multiple run_workflow calls
          // in one parallel batch, but we don't constrain it.
          for (const r of results) {
            const pa = extractPendingApproval(r.capabilitySlug, r.result);
            if (pa) {
              await persistTurnRow({
                conversationId: conversation.id,
                role: 'assistant',
                content: '',
                agentVersionId,
                modelId: resolvedModel,
                providerSlug: currentProviderSlug,
                metadata: {
                  pendingApproval: pa,
                  ...(anySkipFollowup ? privacyField(privacyScope) : {}),
                },
              });
              yield { type: 'approval_required', pendingApproval: pa };
            }
          }

          if (anySkipFollowup) {
            // The provider that served the turn — see `currentBreakerKey`.
            getBreaker(currentBreakerKey).recordSuccess();
            if (citations.length > 0) {
              yield { type: 'citations', citations };
            }
            yield buildDoneEvent(
              resolvedModel,
              usage,
              resolvedProviderSlug,
              request.includeTrace ? initialBreakdown : undefined,
              aggregateSideEffectModels(
                turnToolCalls.map((t) => t.sideEffectModel),
                summarizerSideEffect
              ),
              finishReason
            );
            return;
          }

          // Rebuild messages with the assistant turn (carrying all tool
          // calls) followed by each tool result message.
          messages = [
            ...messages,
            {
              role: 'assistant',
              content: assistantText,
              toolCalls: toolCallArray,
              ...(reasoning ? { reasoning } : {}),
            },
            ...toolResultMessages,
          ];
        }
      }

      log.warn('Chat tool loop hit iteration cap', {
        agentSlug: request.agentSlug,
        iterations: MAX_TOOL_ITERATIONS,
      });
      yield await endWithError(
        'tool_loop_cap',
        `Exceeded maximum tool iterations (${MAX_TOOL_ITERATIONS})`
      );
    } catch (err) {
      // Set chatSpanError up front so every caught-exception path (including
      // ChatError early-return below) marks the chat.turn span as error in
      // the finally. In-try `yield errorEvent(...); return;` paths are
      // application-level outcomes (HTTP 4xx-equivalent) and keep span ok.
      chatSpanError = err;

      if (err instanceof ChatError) {
        log.warn('Chat handler surfaced known error', {
          code: err.code,
          message: err.message,
          agentSlug: request.agentSlug,
          conversationId,
        });
        yield errorEvent(err.code, err.message);
        return;
      }
      if (err instanceof ProviderError) {
        log.warn('Provider error during chat', {
          code: err.code,
          message: err.message,
          agentSlug: request.agentSlug,
          conversationId,
        });
        // Use the registry's safe message — raw ProviderError messages
        // contain internal details (env var names, provider slugs, base URLs)
        // that must not reach the browser.
        const safe = getUserFacingError(err.code, chatErrorWords);
        // The balance is not a budget, nor is a model with no price: no
        // budget_exceeded webhook names either (§144 t-1216, t-1224).
        if (
          err instanceof SpendCapExceededError &&
          budgetNotice &&
          err.cap !== 'balance' &&
          err.cap !== 'unrated'
        ) {
          notifyBudgetExceeded({ ...budgetNotice, cap: err.cap, request, conversationId });
        }
        // Same reason the generic path below does it. This branch returns
        // early, so without it a provider failure that exhausted its
        // fallbacks — or a request fault like `truncated_no_output`, which
        // now ends the turn here rather than failing over — leaves the user
        // message unanswered on reload.
        // Refused under `block` (§127 t-1014, t-1017, t-1018): every later
        // turn would resend what held the details and be refused again. Leave
        // out of later history this turn's rows and any earlier row that held
        // them, and discard a summary that held them; all of it stays in the
        // transcript. Delete a memory that held them: it is sent in every
        // conversation with this agent. Details in the assistant's setup are
        // not ours to leave out: the reader is told to ask an administrator.
        // A refusal for confidential content (§130) is left out and placed
        // the same way, from where the stage found the refused group's
        // content, and told with its own codes.
        const refusalKind = privacyRefusalKind(err.code);
        if (refusalKind !== null) {
          const placed = this.placeBlockedTurn(
            err,
            builtRequest,
            refusedCallMessageCount,
            refusalKind
          );
          await this.leaveRowsOutOfHistory(
            [...turnRowIds, ...(placed?.earlierRowIds ?? [])],
            conversationId,
            request.userId,
            log,
            refusalKind === 'confidential' ? PRIVACY_CONFIDENTIAL : PRIVACY_BLOCKED
          );
          if (placed?.summary && builtRequest) {
            await this.forgetSummary(conversationId, request.userId, builtRequest.summaryPin, log);
          }
          if (placed && placed.memories.length > 0 && builtRequest) {
            await this.forgetMemories(placed.memories, builtRequest.agentId, request.userId, log);
          }
          if (placed) {
            // Where, never what: the kinds of source and how many rows.
            log.warn(
              refusalKind === 'confidential'
                ? 'Chat turn refused for confidential content'
                : 'Chat turn refused for personal details',
              {
                conversationId,
                code: placed.code,
                turn: placed.turn,
                earlierRows: placed.earlierRowIds.length,
                summary: placed.summary,
                memories: placed.memories.length,
                setup: placed.setup,
              }
            );
          }
          const code = placed?.code ?? err.code;
          await persistErrorMarker(code);
          yield errorEvent(code, getUserFacingError(code, chatErrorWords).message);
          return;
        }
        await persistErrorMarker(err.code);
        // A spend cap ends with the words a refusal before the turn uses.
        yield errorEvent(
          err.code,
          err instanceof SpendCapExceededError ? refusalText(err.code) : safe.message
        );
        return;
      }
      // Not on a client abort — see `isClientAbort`.
      //
      // Defence, not a second live site: both shipped adapters raise an in-loop
      // abort as `ProviderError('request aborted', { code: 'aborted' })`, and
      // the `instanceof ProviderError` branch above returns before reaching
      // this line — so a cancellation from either of them never got here. It
      // guards the shape a FORK adapter can still produce: a raw `AbortError`,
      // or anything else not funnelled through `toProviderError`.
      if (resolvedProviderSlug && !isClientAbort(err, request.signal)) {
        getBreaker(resolvedBreakerKey ?? resolvedProviderSlug).recordFailure();
      }
      const reference = recordFailure('Streaming chat handler crashed', err, {
        log,
        requestId: request.requestId,
        meta: { agentSlug: request.agentSlug, userId: request.userId, conversationId },
        problem: {
          code: 'CHAT_FAILED',
          ...(conversationId ? { related: { kind: 'conversation', id: conversationId } } : {}),
        },
      });

      await persistErrorMarker('internal_error');

      // Do NOT forward raw err.message — it can leak Prisma internals,
      // provider SDK details, and internal hostnames to the client. The
      // detailed error has already been logged above, under the reference.
      yield errorEvent('internal_error', 'An unexpected error occurred', reference);
    } finally {
      // `withSpanGenerator` opts out of auto-status via `manualStatus: true`
      // and handles `safeEnd` itself. Map captured `chatSpanError` (the
      // catch above swallows ChatError / ProviderError / generic errors and
      // yields error events instead of rethrowing) to error status here.
      if (chatSpanError !== undefined) {
        setSpanStatus(chatSpan, {
          code: 'error',
          message: chatSpanError instanceof Error ? chatSpanError.message : 'chat failed',
        });
      } else {
        setSpanStatus(chatSpan, { code: 'ok' });
      }
    }
  }

  private async loadAgent(slug: string): Promise<AgentWithProfile> {
    // A platform slug (a judge, the case generator, the clean-up assistant)
    // names the org's platform instance only. An org's own agent that took
    // the slug before it was reserved (§116 t-725) is refused as not found
    // rather than run in the platform agent's place.
    // One snapshot for the row and its newest version, so the pin names the
    // config this turn runs even if an edit commits mid-read (t-779).
    const agent = await readAgentConsistently(prisma, (tx) =>
      tx.aiAgent.findFirst({
        where: { slug, isActive: true, ...platformSlugWhere(slug) },
        include: { profile: true, versions: LATEST_AGENT_VERSION_ID_INCLUDE },
      })
    );
    if (!agent) {
      throw new ChatError('agent_not_found', `Active agent '${slug}' not found`);
    }
    return agent;
  }

  private async loadOrCreateConversation(
    agent: AiAgent,
    request: ChatRequest,
    maxConversationsPerUser: number | null
  ): Promise<AiConversation> {
    if (request.conversationId) {
      const existing = await prisma.aiConversation.findFirst({
        where: {
          id: request.conversationId,
          ...conversationOwner(request.userId),
          agentId: agent.id,
          isActive: true,
        },
      });
      if (!existing) {
        throw new ChatError('conversation_not_found', 'Conversation not found');
      }
      return existing;
    }

    // Enforce per-user conversation cap before creating a new one.
    // Note: this is a soft cap — concurrent requests may race past the count
    // check, which is acceptable for a usage limit (not a security boundary).
    //
    // Not for an embed visitor (#705, t-765; owner ruling, 2026-10-06). A
    // user who reaches the cap can archive conversations to get back under
    // it; a visitor cannot, every page load opens a new conversation, and
    // everyone behind one NAT is the same visitor, so the cap would lock a
    // whole office out until retention cleared the rows. The widget stays
    // bounded by the per-token-and-IP rate limit and the agent's budget.
    if (maxConversationsPerUser !== null && !isEmbedUserId(request.userId)) {
      const count = await prisma.aiConversation.count({
        where: { userId: request.userId, agentId: agent.id, isActive: true },
      });
      if (count >= maxConversationsPerUser) {
        throw new ChatError(
          'conversation_cap_reached',
          `You have reached the maximum number of conversations (${maxConversationsPerUser}) for this agent.`
        );
      }
    }

    const data: Prisma.AiConversationUncheckedCreateInput = {
      ...conversationOwner(request.userId),
      agentId: agent.id,
      // Title from whichever text this turn carries. An opening turn has no user
      // message, so the opener stands in — a conversation titled from the agent's
      // own prompt still reads sensibly in the list, and an empty title does not.
      title: (request.message?.trim() || request.openingTurn?.content?.trim() || '').slice(0, 80),
    };
    if (request.contextType !== undefined) data.contextType = request.contextType;
    if (request.contextId !== undefined) data.contextId = request.contextId;

    const conversation = await prisma.aiConversation.create({ data });
    touchAgentLastActive(agent.id, conversation.createdAt);
    emitHookEvent('conversation.started', {
      conversationId: conversation.id,
      agentId: agent.id,
      agentSlug: agent.slug,
      ...conversationOwner(request.userId),
    });
    return conversation;
  }

  /**
   * The summary pin's position, or `null` when its row no longer exists.
   *
   * `userId` here and on the history reads below is the caller the conversation
   * was loaded for, and its owner (`loadOrCreateConversation` matched it):
   * naming it is what confines the read for the owner layer
   * (`lib/db/owner-extension.ts`).
   */
  private async resolvePin(
    conversationId: string,
    userId: string,
    pinId: string
  ): Promise<HistoryPin | null> {
    const row = await prisma.aiMessage.findFirst({
      where: { id: pinId, conversationId, conversation: conversationOwner(userId) },
      select: { id: true, createdAt: true },
    });
    return row ? { id: row.id, createdAt: row.createdAt } : null;
  }

  /**
   * Yields the turn's `warn` notes (§130) just before the first event that
   * ends the turn: `done`, an `error`, or `budget_exceeded_per_turn`. In one
   * place rather than at each ending, so an ending added later cannot leave
   * the note out (t-1039). Placed there, the note comes after the answer, and
   * after whatever an ending does before yielding its event: in the catch,
   * the error marker and leaving a refused turn out of history. A reader that
   * stops at the note, or at the error after it, stops the turn only once
   * that work is done. The embed widget stops reading at an error, so the
   * note goes before it, not after. Once per turn: a turn the per-turn cap
   * ends sends that event and `done`. A turn ended before its conversation
   * was loaded sent nothing, so has none.
   *
   * Outside `runInner`'s catch, so a failure here is caught here: the note is
   * dropped and the turn's own ending still goes out.
   */
  private async *withConfidentialNotes(
    events: AsyncGenerator<ChatEvent, void, unknown>,
    scope: PrivacyScope,
    userId: string,
    noted: NoteTarget,
    log: typeof logger
  ): AsyncGenerator<ChatEvent, void, unknown> {
    let shown = false;
    for await (const event of events) {
      if (!shown && TURN_ENDING_EVENTS.has(event.type)) {
        shown = true;
        if (noted.conversationId) {
          try {
            yield* this.confidentialNotes(scope, noted.conversationId, noted.movedTo, userId, log);
          } catch (err) {
            log.warn('Failed to show the confidential-content note', {
              conversationId: noted.conversationId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
      yield event;
    }
  }

  /**
   * The notes a turn holding confidential content shows (§130). Two kinds:
   *
   * - **warn** (owner ruling 2026-11-17: a note after sending), once per
   *   conversation per group. A conversation flagged once stays flagged,
   *   because each call resends the message that was flagged, so keying on
   *   "this turn's calls held it" would repeat it on every turn.
   * - **moved** (t-1038), once per conversation: the turn was answered on the
   *   model for confidential messages, and later turns will be too.
   *
   * What was shown is kept on the conversation (`metadata.confidentialNoted`,
   * `metadata.confidentialMoved`), so it survives the history being
   * summarised or pruned. Shown even if that write fails: a repeat is better
   * than a note never seen. Never names what was found.
   */
  private async *confidentialNotes(
    scope: PrivacyScope,
    conversationId: string,
    movedTo: NoteTarget['movedTo'],
    userId: string,
    log: typeof logger
  ): AsyncGenerator<ChatEvent> {
    const decisions = privacySummary(scope)?.confidential;
    const warned = decisions
      ? SENSITIVITY_GROUPS.filter((g) => decisions[g]?.includes('warned'))
      : [];
    if (warned.length === 0 && movedTo === null) return;
    const owned = { id: conversationId, ...conversationOwner(userId) };
    let read: { metadata: Prisma.JsonObject; stored: Prisma.JsonValue | null } | null = null;
    let toNote: SensitivityGroup[] = warned;
    let showMoved = movedTo !== null;
    try {
      const row = await prisma.aiConversation.findFirst({
        where: owned,
        select: { metadata: true },
      });
      if (row) {
        const metadata = isJsonObject(row.metadata) ? row.metadata : {};
        const noted = Array.isArray(metadata.confidentialNoted) ? metadata.confidentialNoted : [];
        toNote = warned.filter((g) => !noted.includes(g));
        showMoved = showMoved && metadata.confidentialMoved !== true;
        read = {
          metadata: {
            ...metadata,
            ...(toNote.length > 0 ? { confidentialNoted: [...noted, ...toNote] } : {}),
            ...(showMoved ? { confidentialMoved: true } : {}),
          },
          stored: row.metadata,
        };
      }
    } catch (err) {
      log.warn('Failed to read which confidential-content notes were shown', {
        conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (toNote.length === 0 && !showMoved) return;
    // Shown before it is recorded: a reader who left before the note arrived
    // is told again next turn, rather than never.
    if (showMoved && movedTo !== null) {
      yield {
        type: 'warning',
        code: CONFIDENTIAL_MOVED_CODE,
        message: confidentialMovedNote(movedTo),
      };
    }
    for (const group of toNote) {
      yield {
        type: 'warning',
        code: CONFIDENTIAL_NOTE_CODES[group],
        message: CONFIDENTIAL_NOTES[group],
      };
    }
    if (!read) return;
    try {
      // Only over the metadata it read: a write made since is kept, and this
      // one is dropped, so at worst the note is shown again.
      await prisma.aiConversation.updateMany({
        where: {
          ...owned,
          metadata: read.stored === null ? { equals: Prisma.AnyNull } : { equals: read.stored },
        },
        data: { metadata: read.metadata },
      });
    } catch (err) {
      log.warn('Failed to record a confidential-content note as shown', {
        conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * The rows a later call may resend: without error markers, and without the
   * rows of a turn the privacy layer refused (`isLeftOutOfHistory`). This
   * history is only ever used to rebuild the prompt (`historyRows`, the
   * summary threshold, the first-turn check) and never returned to a caller,
   * so the summariser never sees either kind. Excluded in JS rather than the
   * `where` because both flags live in a JSON column.
   */
  private resendableRows(messages: AiMessage[]): AiMessage[] {
    return messages.filter((m) => !isLeftOutOfHistory(m.metadata));
  }

  /**
   * Where a refusal under `block` found the details, when the refused call is
   * one this turn made and the stage said where (t-1017). Null otherwise, and
   * then only the turn's own rows are left out, as in t-1014.
   */
  private placeBlockedTurn(
    err: ProviderError,
    built: BuiltTurnRequest | null,
    refusedCallMessageCount: number | null,
    kind: PrivacyRefusalKind
  ): PlacedPrivacyRefusal | null {
    if (!built || refusedCallMessageCount === null || !(err instanceof PrivacyRefusedError)) {
      return null;
    }
    return placePrivacyRefusal(
      err.found,
      { ...built, messageCount: refusedCallMessageCount },
      kind
    );
  }

  /**
   * Mark rows so every later history read leaves them out (§127 t-1014): the
   * rows of a turn the privacy layer refused under `block`, and any earlier
   * row the refusal found personal details in (t-1017). That also heals an
   * earlier refused turn whose own marking failed. They stay in the
   * transcript and the audit trail. Best effort, like the error marker. If
   * the write fails, nothing retries it here. Nothing is sent while the rows
   * are resent, and the next refusal that can say where it found the details
   * (a chat call this handler made) finds the rows that are still in the
   * prompt and marks them.
   *
   * The metadata is read back here rather than taken from what the turn
   * wrote, so anything set on a row before this read (a fork's hook on
   * `message.created`, say) is kept. Only the rows the read finds are
   * updated, so a row removed before it is skipped. Not atomic with the
   * update: a write or removal in the moment between the two is lost, or
   * rolls the batch back. Nothing in core writes a message after creating it.
   */
  private async leaveRowsOutOfHistory(
    ids: string[],
    conversationId: string | null,
    userId: string,
    log: typeof logger,
    // What the rows are left out for: personal details under `block`, or
    // confidential content under a group's policy (§130).
    marker: typeof PRIVACY_BLOCKED | typeof PRIVACY_CONFIDENTIAL = PRIVACY_BLOCKED
  ): Promise<void> {
    if (ids.length === 0 || !conversationId) return;
    try {
      const owned = { conversationId, conversation: conversationOwner(userId) };
      const rows = await prisma.aiMessage.findMany({
        where: { id: { in: ids }, ...owned },
        select: { id: true, metadata: true },
      });
      await prisma.$transaction(
        rows.map((row) =>
          prisma.aiMessage.update({
            where: { id: row.id, ...owned },
            data: {
              metadata: {
                ...(isJsonObject(row.metadata) ? row.metadata : {}),
                excludedFromHistory: marker,
              },
            },
            select: { id: true },
          })
        )
      );
    } catch (err) {
      log.warn('Failed to leave privacy-refused rows out of history', {
        messageIds: ids,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Forget a stored summary the privacy layer found personal details in
   * (t-1017; owner ruling 2026-11-12: the conversation carries on and
   * forgets). Under `block` it can never be sent again, and it cannot be
   * rebuilt from itself: the summariser's call would carry it and be refused.
   *
   * Its text is replaced by the gap note alone ("up to N earlier messages may
   * not be described"), N counting every row up to the pin, and the pin is
   * kept. So the rows it covered are never read again (re-read, any that hold
   * details would be refused again, in the prompt or, past the cap, in a
   * summariser call nothing can place), the model is told what it no longer
   * has, and later folds carry the note forward as they carry any gap.
   * Without a pin there is nothing to keep, and the summary is cleared.
   *
   * Only if the pin is still the one this turn read: a concurrent turn that
   * moved it wrote a summary of its own, and this turn knows nothing about
   * that one. Best effort, like the marking: if it fails, the next refusal
   * finds the same summary.
   */
  private async forgetSummary(
    conversationId: string | null,
    userId: string,
    pin: string | null,
    log: typeof logger
  ): Promise<void> {
    if (!conversationId) return;
    try {
      const owned = { conversationId, conversation: conversationOwner(userId) };
      const pinRow = pin
        ? await prisma.aiMessage.findFirst({
            where: { id: pin, ...owned },
            select: { createdAt: true },
          })
        : null;
      const covered = pinRow
        ? await prisma.aiMessage.count({
            where: { ...owned, createdAt: { lte: pinRow.createdAt } },
          })
        : 0;
      await prisma.aiConversation.updateMany({
        where: { id: conversationId, ...conversationOwner(userId), summaryUpToMessageId: pin },
        data:
          pinRow && covered > 0
            ? { summary: withGapNote('', covered) }
            : { summary: null, summaryUpToMessageId: null },
      });
    } catch (err) {
      log.warn('Failed to forget a privacy-refused conversation summary', {
        conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Delete the user's memories the privacy layer found personal details in
   * (t-1018; owner ruling 2026-11-12: carry on and forget). Each is sent in
   * every conversation the user has with this agent, so under `block` every
   * turn would be refused, and nothing else can remove one: the capability
   * that writes them needs an LLM call, and no page or API deletes them.
   *
   * Only a memory still as this turn read it: one rewritten since (a
   * concurrent turn's `write_user_memory`) is not the one that was refused,
   * and is kept. Best effort, like the marking: if it fails, the next refusal
   * finds the same memory.
   */
  private async forgetMemories(
    memories: readonly SentMemory[],
    agentId: string,
    userId: string,
    log: typeof logger
  ): Promise<void> {
    try {
      const { count } = await prisma.aiUserMemory.deleteMany({
        where: {
          userId,
          agentId,
          OR: memories.map(({ id, updatedAt }) => ({ id, updatedAt })),
        },
      });
      // Rewritten since this turn read it, or already gone: kept, and the
      // next refusal finds it if it still holds details. Counts only.
      if (count < memories.length) {
        log.warn('Some privacy-refused user memories were not deleted', {
          memories: memories.length,
          deleted: count,
        });
      }
    } catch (err) {
      // A count, never a key or a value.
      log.warn('Failed to forget privacy-refused user memories', {
        memories: memories.length,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * The rows after `pin`, oldest first.
   *
   * Reading from the summary's pin onward — rather than the newest N rows and
   * hoping the pin is among them — is what guarantees the summary sees every row
   * after the point it covers, however many a turn wrote (#655). The summary
   * describes everything up to and including the pin, so the pin row itself is
   * not returned. `overflow` says more than {@link HISTORY_LOAD_LIMIT} rows
   * follow it: what came back is the OLDEST of them, and the caller folds them
   * into the summary and reads again.
   *
   * Ordered `createdAt` then `id`, the same total order as the newest-first read.
   * `excludeId` is the turn's own user message: a re-read made after it was
   * persisted would otherwise return it and the prompt would carry it twice.
   */
  private async loadHistoryFromPin(
    conversationId: string,
    userId: string,
    pin: HistoryPin,
    excludeId?: string
  ): Promise<HistoryFromPin> {
    const fetched = await prisma.aiMessage.findMany({
      where: {
        conversationId,
        conversation: conversationOwner(userId),
        ...rowsAfterPin(pin),
        ...(excludeId ? { NOT: { id: excludeId } } : {}),
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      // One extra row, so exactly the limit is not mistaken for an overflow.
      take: HISTORY_LOAD_LIMIT + 1,
    });
    const kept = fetched.slice(0, HISTORY_LOAD_LIMIT);
    const last = kept[kept.length - 1];
    return {
      rows: this.resendableRows(kept),
      overflow: fetched.length > HISTORY_LOAD_LIMIT,
      lastFetched: last ? { id: last.id, createdAt: last.createdAt } : null,
    };
  }

  /**
   * The newest {@link HISTORY_LOAD_LIMIT} rows, oldest first. Used when there is
   * no pin (or its row is gone), and as the fallback when the rows after a pin
   * could not all be folded in.
   *
   * `omitted` is an upper bound on the rows this read did not reach that nothing
   * describes — everything older than the window, or, given `afterPin`, only
   * what follows the pin (older rows are the summary's). It counts the rows
   * left out of history too (error markers, a privacy-refused turn's), which a
   * read never shows, so it can overstate; the prompt says "up to". `excludeId` is the turn's own user message, which a read made after
   * it was persisted would otherwise return and the prompt would carry twice.
   */
  private async loadNewestHistory(
    conversationId: string,
    userId: string,
    afterPin: HistoryPin | null,
    excludeId?: string
  ): Promise<NewestHistory> {
    const scope = {
      conversationId,
      conversation: conversationOwner(userId),
      ...(excludeId ? { NOT: { id: excludeId } } : {}),
      // Never a row the pin already covers, whatever has been written since.
      ...(afterPin ? rowsAfterPin(afterPin) : {}),
    };
    // Secondary sort on `id` ensures deterministic ordering for messages
    // persisted in the same millisecond.
    const fetched = await prisma.aiMessage.findMany({
      where: scope,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      // One extra row, so exactly the limit is not mistaken for a truncation.
      take: HISTORY_LOAD_LIMIT + 1,
    });
    const unseen =
      fetched.length > HISTORY_LOAD_LIMIT ? await prisma.aiMessage.count({ where: scope }) : 0;
    return {
      rows: this.resendableRows(fetched.slice(0, HISTORY_LOAD_LIMIT)).reverse(),
      omitted: Math.max(0, unseen - HISTORY_LOAD_LIMIT),
    };
  }

  /**
   * Fetch the workflow execution + its terminal step's `output.sources`
   * for snapshot onto the next assistant message. Returns:
   *
   * - `executionId` — pinned onto `AiMessage.workflowExecutionId`
   * - `versionId`   — pinned onto `AiMessage.workflowVersionId` (may be null
   *                   for legacy executions written before workflow versioning)
   * - `sources`     — the terminal trace entry's `provenance` array, lifted
   *                   onto `MessageProvenance.workflowSources`
   *
   * Failure modes (all return `null`):
   *
   * - Row not found (e.g. pruned between dispatch and message persist)
   * - Trace is malformed (parser returns empty array via the `.catch`
   *   fallback in `executionTraceSchema`)
   * - Terminal entry has no `provenance` field
   *
   * Failure here MUST NOT abort the chat turn — provenance is best-effort
   * audit metadata, not part of the user-facing happy path. Errors are
   * logged at warn level and treated as "no snapshot available."
   */
  private async snapshotWorkflowProvenance(
    executionId: string
  ): Promise<{ executionId: string; versionId: string | null; sources: ProvenanceItem[] } | null> {
    try {
      const exec = await prisma.aiWorkflowExecution.findUnique({
        where: { id: executionId },
        select: { id: true, versionId: true, executionTrace: true },
      });
      if (!exec) return null;
      const parsed = executionTraceSchema.safeParse(exec.executionTrace);
      if (!parsed.success || parsed.data.length === 0) {
        return { executionId: exec.id, versionId: exec.versionId, sources: [] };
      }
      // Walk back to the last entry that completed successfully and
      // carries a provenance array. Skipped / failed entries don't
      // contribute to the audit signal for the message the user sees.
      const sources: ProvenanceItem[] = [];
      for (let i = parsed.data.length - 1; i >= 0; i--) {
        const entry = parsed.data[i];
        if (entry?.status === 'completed' && entry.provenance && entry.provenance.length > 0) {
          sources.push(...entry.provenance);
          break;
        }
      }
      return { executionId: exec.id, versionId: exec.versionId, sources };
    } catch (err) {
      logger.warn('Failed to snapshot workflow provenance (non-fatal)', {
        executionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  private async persistMessage(params: PersistMessageParams): Promise<AiMessage> {
    const data: Prisma.AiMessageUncheckedCreateInput = {
      conversationId: params.conversationId,
      role: params.role,
      content: params.content,
    };
    if (params.capabilitySlug !== undefined) data.capabilitySlug = params.capabilitySlug;
    if (params.toolCallId !== undefined) data.toolCallId = params.toolCallId;
    if (params.metadata !== undefined) {
      // `MessageMetadata` is a structured, JSON-serializable shape; the cast
      // bridges TypeScript's interface-vs-indexed-object mismatch with Prisma's
      // `InputJsonValue` — it is not laundering unvalidated data.
      data.metadata = params.metadata as Prisma.InputJsonValue;
    }
    if (params.agentVersionId !== undefined) data.agentVersionId = params.agentVersionId;
    if (params.workflowExecutionId !== undefined)
      data.workflowExecutionId = params.workflowExecutionId;
    if (params.workflowVersionId !== undefined) data.workflowVersionId = params.workflowVersionId;
    if (params.modelId !== undefined) data.modelId = params.modelId;
    if (params.providerSlug !== undefined) data.providerSlug = params.providerSlug;
    if (params.provenance !== undefined) {
      // Same cast posture as `metadata` above — `MessageProvenance` is a
      // structured, JSON-serializable shape; not unvalidated data.
      data.provenance = params.provenance as Prisma.InputJsonValue;
    }
    return prisma.aiMessage.create({ data });
  }

  /**
   * Write an `AiEvaluationLog` row when the chat turn is running inside
   * an evaluation context. No-op for any other contextType.
   *
   * Failure here MUST NOT abort the chat turn — eval logs are an audit
   * surface, not part of the user-facing happy path. Errors are logged
   * at warn level and swallowed (same posture as `logCost`).
   *
   * Ownership: the caller's `userId` is verified against the session's
   * `userId` on first write. A mismatch (or a missing session) marks
   * the cache `denied` for the rest of the turn — every subsequent
   * `writeEvaluationLog` for the same session is a silent no-op. This
   * prevents one admin from mirroring chat events into another admin's
   * evaluation session via the `contextId` request body field.
   */
  private async writeEvaluationLog(params: WriteEvaluationLogParams): Promise<void> {
    if (params.contextType !== 'evaluation' || !params.contextId) return;

    const sessionId = params.contextId;

    try {
      if (!this.evaluationSequence || this.evaluationSequence.sessionId !== sessionId) {
        // First write for this session: confirm it exists AND belongs to
        // the calling user. `findFirst({ id, userId })` returns null on
        // either miss — we don't need (or want) to distinguish the two.
        const owned = await prisma.aiEvaluationSession.findFirst({
          where: { id: sessionId, userId: params.userId },
          select: { id: true },
        });
        if (!owned) {
          logger.warn('Evaluation log write denied — session not owned by caller', {
            sessionId,
            userId: params.userId,
            eventType: params.eventType,
          });
          this.evaluationSequence = { sessionId, denied: true };
          return;
        }

        const last = await prisma.aiEvaluationLog.findFirst({
          where: { sessionId },
          orderBy: { sequenceNumber: 'desc' },
          select: { sequenceNumber: true },
        });
        this.evaluationSequence = {
          sessionId,
          nextNumber: (last?.sequenceNumber ?? 0) + 1,
          denied: false,
        };
      }
      if (this.evaluationSequence.denied) return;
      const sequenceNumber = this.evaluationSequence.nextNumber++;

      const data: Prisma.AiEvaluationLogUncheckedCreateInput = {
        sessionId,
        sequenceNumber,
        eventType: params.eventType,
      };
      if (params.content !== undefined) data.content = params.content;
      if (params.messageId !== undefined) data.messageId = params.messageId;
      if (params.capabilitySlug !== undefined) data.capabilitySlug = params.capabilitySlug;
      if (params.inputData !== undefined)
        data.inputData = params.inputData as Prisma.InputJsonValue;
      if (params.outputData !== undefined)
        data.outputData = params.outputData as Prisma.InputJsonValue;
      if (params.executionTimeMs !== undefined) data.executionTimeMs = params.executionTimeMs;
      if (params.tokenUsage !== undefined) data.tokenUsage = params.tokenUsage;
      if (params.metadata !== undefined) data.metadata = params.metadata as Prisma.InputJsonValue;

      await prisma.aiEvaluationLog.create({ data });
    } catch (err) {
      logger.warn('Failed to write evaluation log (non-fatal)', {
        sessionId,
        eventType: params.eventType,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/** Convenience wrapper — most callers will use this. */
export function streamChat(request: ChatRequest): ChatStream {
  return new StreamingChatHandler().run(request);
}

/**
 * Whether the stream ended because the CLIENT went away — stop pressed, tab
 * closed, navigation mid-answer.
 *
 * Kept as one predicate because two places have to agree about it, and the
 * consequence of them disagreeing is invisible: the circuit breaker exists to
 * route around a provider that is unwell, and a reader changing their mind is
 * not evidence of that. At `failureThreshold: 5`, five cancelled streams open
 * the circuit for a provider slug across every agent using it.
 *
 * **The caller's signal is the authority when we have one.** The fallbacks
 * exist because the abort reaches us from three places that do not agree on the
 * shape — `AbortController` raises a DOMException named `AbortError`, the
 * provider SDKs wrap it, and undici surfaces a plain `Error` whose message
 * merely contains "aborted" — but a substring test against a provider-supplied
 * message is a poor last resort: a 400 that echoes user text containing the
 * word "aborted" would suppress a breaker record that a genuinely sick provider
 * had earned. So the loose test only applies when there was no signal to ask.
 */
function isClientAbort(err: unknown, signal?: AbortSignal): boolean {
  // Authoritative: the caller hung up, whatever the error looks like.
  if (signal?.aborted) return true;
  // A `ProviderError` states its own kind. Both shipped adapters raise
  // `code: 'aborted'` for an in-loop abort, so the code is the answer and the
  // message must NOT be consulted — a 502 whose body echoes user text
  // containing "aborted" is a provider failure, and the breaker should hear
  // about it. This branch is what makes that true on the signal-less path too:
  // the evaluation runner spreads `signal` conditionally
  // (`run-cases/agent-case.ts`), so a run without one used to fall through to
  // the substring test below.
  if (err instanceof ProviderError) return err.code === 'aborted';
  if (!(err instanceof Error)) return false;
  // Unambiguous: nothing else is named this.
  if (err.name === 'AbortError') return true;
  // Last resort, for a raw undici-style error on a signal-less call.
  return signal === undefined && err.message.includes('aborted');
}

/** What a turn's confidential-content notes need: where to keep them, and whether it moved. */
interface NoteTarget {
  /** Its conversation, once loaded. */
  conversationId: string | null;
  /** Set when the turn moved to the model for confidential messages (§130 t-1038). */
  movedTo: 'local' | 'trusted' | null;
}

/** The events a turn ends on; the `warn` note goes before the first of them. */
const TURN_ENDING_EVENTS: ReadonlySet<ChatEvent['type']> = new Set([
  'done',
  'error',
  'budget_exceeded_per_turn',
]);

/** The turn's logger, carrying its request and visitor ids when it has them. */
function turnLogger(request: ChatRequest): typeof logger {
  return request.requestId || request.visitorId
    ? logger.withContext({ requestId: request.requestId, visitorId: request.visitorId })
    : logger;
}

function errorEvent(code: string, message: string, reference?: string): ChatEvent {
  return { type: 'error', code, message, ...(reference && { reference }) };
}

/**
 * The error a turn ends with when `model` cannot read its attachments, or
 * null when it can (or there are none). `whose` names the model to the
 * reader: the agent's, or the model for confidential messages a turn moved
 * to (§130 t-1038).
 */
async function attachmentGateError(
  providerSlug: string,
  model: string,
  hasImages: boolean,
  hasPdfs: boolean,
  whose: string
): Promise<ChatEvent | null> {
  const required: AttachmentCapability[] = [];
  if (hasImages) required.push('vision');
  if (hasPdfs) required.push('documents');
  if (required.length === 0) return null;
  try {
    await assertModelSupportsAttachments(providerSlug, model, required);
    return null;
  } catch (err) {
    if (!(err instanceof ProviderError) || err.code !== 'CAPABILITY_NOT_SUPPORTED') throw err;
    if (hasImages && !hasPdfs) {
      return errorEvent(
        'IMAGE_NOT_SUPPORTED',
        `${whose} can't process images. Switch the model to one with vision support.`
      );
    }
    if (hasPdfs && !hasImages) {
      return errorEvent(
        'PDF_NOT_SUPPORTED',
        `${whose} can't process PDFs. Switch the model to one with document support.`
      );
    }
    return errorEvent(
      'IMAGE_NOT_SUPPORTED',
      `${whose} can't process all of the attached files. Switch the model or remove unsupported attachments.`
    );
  }
}

/** A budget refusal: the code and words a turn ends with, and which cap stopped it. */
interface BudgetRefusalReason {
  code: (typeof SPEND_CAP_CODES)[SpendCap];
  cap: SpendCap;
  message: string;
}

/**
 * The words a turn ends with when a budget cap stops it: the error registry's
 * message and action for the code, so a refusal before the turn and one the
 * provider gate makes part way through say the same thing, and the admin chat
 * (which maps the code through the registry itself) agrees with both.
 */
function refusalText(code: string): string {
  const { message, action } = getUserFacingError(code, chatErrorWords);
  return action ? `${message} ${action}` : message;
}

/**
 * The code and words for a turn `checkBudget` refused, naming the cap that
 * did it (§110 t-788). The global cap first, then the org's, then the agent's:
 * the widest cap is the one no admin of this agent or org can lift, so it is
 * the one worth saying. The org and global messages name no amount — the
 * reader may be an embed visitor, and those caps are not theirs to know.
 */
function budgetRefusal(
  budget: BudgetStatus,
  options: { ownKey?: boolean } = {}
): BudgetRefusalReason {
  // A turn on the org's own key is refused only for its agent's cap (§137), so
  // that is the cap it names, whichever others are also reached.
  const cap: SpendCap = options.ownKey
    ? 'agent'
    : budget.globalCapExceeded
      ? 'global'
      : budget.orgCapExceeded
        ? 'org'
        : 'agent';
  const code = SPEND_CAP_CODES[cap];
  return { code, cap, message: refusalText(code) };
}

/** The agent fields the `budget_exceeded` webhook names. */
type BudgetNoticeAgent = Pick<AgentWithProfile, 'id' | 'slug' | 'name'>;

/**
 * Send the `budget_exceeded` webhook for a turn a budget cap ended, whether it
 * was refused before it started or stopped by the provider gate part way.
 * `usedUsd` / `limitUsd` are the agent's; `cap` says which cap it was.
 *
 * The actor's name is resolved out-of-band so the chat stream does not wait
 * on it; the dispatcher creates the delivery row inside this call. An embed
 * visitor is not a `User` (#705, t-765): the payload names them as
 * `embedVisitorId` and carries no `actorUserId`, the field a receiver would
 * look up as one, and no name lookup is made for them.
 */
function notifyBudgetExceeded(args: {
  agent: BudgetNoticeAgent;
  budget: BudgetStatus;
  cap: SpendCap;
  request: ChatRequest;
  conversationId: string | null;
}): void {
  const { agent, budget, cap, request, conversationId } = args;
  // Kept alive past the response (t-903): the refused turn's stream closes at
  // once, while the name lookup is still in flight.
  keepRunningAfterResponse(
    (async () => {
      const actorUserId = userIdForUserRef(request.userId);
      const actorUserName = await resolveUserDisplayName(actorUserId);
      await dispatchWebhookEvent('budget_exceeded', {
        agentId: agent.id,
        agentSlug: agent.slug,
        agentName: agent.name,
        ...(actorUserId ? { actorUserId } : { embedVisitorId: request.userId }),
        actorUserName,
        conversationId,
        usedUsd: budget.spent,
        limitUsd: budget.limit,
        cap,
      });
    })(),
    'Webhook dispatch for budget_exceeded',
    { agentId: agent.id }
  );
}

/**
 * Narrow a `run_workflow` capability result to a `PendingApproval`.
 * Returns null for any other capability or for a result that didn't
 * pause. Defensive about shape — the LLM never sees this path so a
 * malformed result indicates a code bug rather than untrusted input.
 */
function extractPendingApproval(slug: string, result: unknown): PendingApproval | null {
  if (slug !== 'run_workflow') return null;
  if (!result || typeof result !== 'object') return null;
  const r = result as Record<string, unknown>;
  if (r.success !== true) return null;
  const data = r.data;
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  if (d.status !== 'pending_approval') return null;
  if (
    typeof d.executionId !== 'string' ||
    typeof d.stepId !== 'string' ||
    typeof d.prompt !== 'string' ||
    typeof d.expiresAt !== 'string' ||
    typeof d.approveToken !== 'string' ||
    typeof d.rejectToken !== 'string'
  ) {
    return null;
  }
  return {
    executionId: d.executionId,
    stepId: d.stepId,
    prompt: d.prompt,
    expiresAt: d.expiresAt,
    approveToken: d.approveToken,
    rejectToken: d.rejectToken,
  };
}

/**
 * Extract the workflow `executionId` from a `run_workflow` capability
 * result envelope when the workflow completed synchronously. Returns
 * `null` for any other capability, for failure envelopes, and for
 * pending-approval results (those flow through `extractPendingApproval`
 * instead). Mirrors the defensive shape-checking of
 * `extractPendingApproval` — a malformed result must not crash the chat
 * turn.
 */
function extractCompletedWorkflowExecutionId(slug: string, result: unknown): string | null {
  if (slug !== 'run_workflow') return null;
  if (!result || typeof result !== 'object') return null;
  const r = result as Record<string, unknown>;
  if (r.success !== true) return null;
  const data = r.data;
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  if (d.status !== 'completed') return null;
  if (typeof d.executionId !== 'string') return null;
  return d.executionId;
}

function buildDoneEvent(
  model: string,
  usage: LlmUsage | null,
  providerSlug?: string | null,
  inputBreakdown?: InputBreakdown,
  sideEffectModels?: SideEffectModelUsage[],
  finishReason?: LlmFinishReason
): ChatEvent {
  const inputTokens = usage?.inputTokens ?? 0;
  const outputTokens = usage?.outputTokens ?? 0;
  const costUsd = usage ? calculateCost(model, inputTokens, outputTokens, usage).totalCostUsd : 0;
  const reconciled = inputBreakdown
    ? reconcileBreakdownToActual(inputBreakdown, inputTokens)
    : undefined;
  const cleanSideEffects =
    sideEffectModels && sideEffectModels.length > 0 ? sideEffectModels : undefined;
  return {
    type: 'done',
    tokenUsage: {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
    },
    costUsd,
    provider: providerSlug ?? undefined,
    model,
    ...(reconciled ? { inputBreakdown: reconciled } : {}),
    ...(cleanSideEffects ? { sideEffectModels: cleanSideEffects } : {}),
    ...(finishReason ? { finishReason } : {}),
  };
}

/**
 * Roll an array of per-tool side-effect model entries plus the optional
 * summariser invocation into a deduplicated list keyed on `kind+model`.
 * Numeric fields are summed across calls; `callCount` reflects how many
 * underlying calls were merged into each entry. Order is preserved
 * from first-seen so the embedding row (from the earliest tool call)
 * lands above the summariser in the UI strip when both appear.
 */
function aggregateSideEffectModels(
  perTool: ReadonlyArray<SideEffectModelUsage | undefined>,
  summarizer: SideEffectModelUsage | undefined
): SideEffectModelUsage[] {
  const byKey = new Map<string, SideEffectModelUsage>();
  const order: string[] = [];
  const merge = (entry: SideEffectModelUsage | undefined): void => {
    if (!entry) return;
    const key = `${entry.kind}::${entry.model}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...entry, callCount: entry.callCount ?? 1 });
      order.push(key);
      return;
    }
    existing.callCount = (existing.callCount ?? 1) + (entry.callCount ?? 1);
    if (typeof entry.inputTokens === 'number') {
      existing.inputTokens = (existing.inputTokens ?? 0) + entry.inputTokens;
    }
    if (typeof entry.outputTokens === 'number') {
      existing.outputTokens = (existing.outputTokens ?? 0) + entry.outputTokens;
    }
    if (typeof entry.costUsd === 'number') {
      existing.costUsd = (existing.costUsd ?? 0) + entry.costUsd;
    }
  };
  for (const e of perTool) merge(e);
  merge(summarizer);
  return order.map((k) => byKey.get(k)!);
}

/**
 * Reconcile the locally-estimated input breakdown against the provider's
 * actual reported `inputTokens` count. The per-section text-token
 * estimates stay as they are (those are attribution — they show how
 * much *content* each part contributes); the leftover delta is moved
 * into `framingOverhead` so the breakdown total is **exactly** equal
 * to the model's reported number.
 *
 * Why this works: the model returns `usage.input_tokens` (OpenAI) /
 * `usage.input_tokens` (Anthropic) on every chat response — that's the
 * authoritative count. Our local estimator is unavoidably imperfect
 * (provider scaffolding around messages, tool-envelope tokens, the
 * provider's exact tokeniser drift). Rather than try to predict every
 * source of drift, we surface it as a single labelled `framingOverhead`
 * row so the popover always sums to the real total.
 */
function reconcileBreakdownToActual(
  breakdown: InputBreakdown,
  actualInputTokens: number
): InputBreakdown {
  if (!actualInputTokens || actualInputTokens <= 0) return breakdown;
  const sumSections =
    breakdown.systemPrompt.tokens +
    (breakdown.contextBlock?.tokens ?? 0) +
    (breakdown.userMemories?.tokens ?? 0) +
    (breakdown.conversationSummary?.tokens ?? 0) +
    (breakdown.conversationHistory?.tokens ?? 0) +
    (breakdown.toolDefinitions?.tokens ?? 0) +
    (breakdown.attachments?.tokens ?? 0) +
    breakdown.userMessage.tokens;
  const overhead = actualInputTokens - sumSections;
  return {
    ...breakdown,
    ...(overhead > 0 ? { framingOverhead: { tokens: overhead, chars: 0 } } : {}),
    totalEstimated: actualInputTokens,
  };
}
