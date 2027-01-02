/**
 * Message array builder
 *
 * Small pure helper that composes the `LlmMessage[]` passed into a
 * provider. The system prompt is always the first message and stays
 * stable across turns (KV-cache friendly); an optional context block
 * is appended as a second `system` message; conversation history is
 * truncated to the last N entries with a visible marker for anything
 * dropped; the new user turn comes last.
 *
 * No state. No DB access. No logging beyond a single warn for
 * malformed roles. Internal to the chat module — not re-exported
 * from the barrel.
 */

import { logger } from '@/lib/logging';
import { isRecord } from '@/lib/utils';
import type { ContentPart, LlmMessage, LlmRole, LlmToolCall } from '@/lib/orchestration/llm/types';
import type { ChatAttachment } from '@/lib/orchestration/chat/types';
import { MAX_HISTORY_MESSAGES } from '@/lib/orchestration/chat/types';
import {
  estimateMessagesTokens,
  estimateTokens,
  truncateToTokenBudget,
} from '@/lib/orchestration/chat/token-estimator';
import { composeSections } from '@/lib/orchestration/agents/resolve-effective-prompt';
import type { InputBreakdown, InputBreakdownPart } from '@/types/orchestration';

/**
 * Estimated token cost per attachment (image/document).
 * LLM providers charge a fixed token amount per image regardless of
 * base64 size (typically 1 000–1 600 tokens). We use the upper bound
 * so history truncation stays conservative.
 */
const ATTACHMENT_OVERHEAD_TOKENS = 1600;

/**
 * Whether a stored message is left out of the history a later call resends.
 * Every reader that rebuilds a conversation for a provider applies it: the
 * chat handler's history reads (and so the summariser), and the `chat_turn`
 * workflow step. Two kinds of row:
 *
 * - **An error marker** (`MessageMetadata.error`). It exists so the client can
 *   show a failed turn. Resent, "[An error occurred …]" burns context and
 *   invites imitation for the rest of the conversation.
 * - **A row of a turn the privacy layer refused under `block`**
 *   (`MessageMetadata.excludedFromHistory`, §127 t-1014). Resent, it would be
 *   refused again on every turn.
 *
 * Read from the row's metadata in code, never as a Prisma JSON-path `NOT`
 * filter: that also drops every row whose metadata is null, which is most of
 * them. Any `excludedFromHistory` value leaves the row out, so a reason added
 * later does not slip back in on a reader that does not know it.
 */
export function isLeftOutOfHistory(metadata: unknown): boolean {
  return isRecord(metadata) && (metadata.error === true || metadata.excludedFromHistory != null);
}

export interface HistoryRow {
  role: string;
  content: string;
  toolCallId?: string | null;
  /**
   * Tool calls the assistant requested on this turn (rehydrated from
   * `AiMessage.metadata.toolCalls`). When present, the message-builder
   * emits the assistant message with `toolCalls` set even if `content`
   * is empty — required so the following `tool` role rows have a valid
   * preceding `tool_calls` block. Without this, OpenAI rejects the
   * conversation with HTTP 400.
   */
  toolCalls?: LlmToolCall[] | null;
}

/** The fixed line the user's memories follow, each in a message of its own. */
const USER_MEMORIES_HEADING =
  '[User memories]\nThe following are things you have previously remembered about this user:';

export interface UserMemoryEntry {
  key: string;
  value: string;
}

export interface BuildMessagesArgs {
  systemInstructions: string;
  contextBlock: string | null;
  history: HistoryRow[];
  newUserMessage: string;
  /**
   * Server-composed opening content for a turn the agent opens (#474). When set
   * — and `newUserMessage` is empty — it is appended as a `system` message
   * instead of a `user` one, so the text steers the opening without appearing in
   * the transcript as the person's own words.
   */
  openingTurn?: string;
  /** File attachments (images, documents) to include with the user message. */
  attachments?: ChatAttachment[];
  /**
   * The turn's attachments as attachment preparation made them (§129,
   * `prepareAttachments()`): a document read to a `text` part headed with
   * its name, or a file marked prepared. Sent after the user's text, in
   * place of `attachments`, which are then ignored. Nothing in them is
   * written to the breakdown but their estimated tokens.
   */
  attachmentParts?: ContentPart[];
  /** Rolling summary of messages older than the truncation window. */
  conversationSummary?: string;
  /** Per-user-per-agent memories to inject into context. */
  userMemories?: UserMemoryEntry[];
  /**
   * Persona text — identity / role / perspective. Composed into the system
   * prompt under a `[Persona]` header before `systemInstructions`. Pass
   * the *resolved* value (after profile inheritance has been applied via
   * `lib/orchestration/agents/resolve-effective-prompt.ts`).
   */
  persona?: string | null;
  /**
   * Guardrails text — refusals, escalation rules, things-not-to-do.
   * Composed under a `[Guardrails]` header after `systemInstructions`.
   * Pass the resolved value (post-inheritance).
   */
  guardrails?: string | null;
  /**
   * Brand voice instructions — tone, register, style. Composed under a
   * `[Brand Voice]` header as the final section. Pass the resolved value
   * (post-inheritance).
   */
  brandVoiceInstructions?: string | null;
  /**
   * Model's context window size in tokens. When set, token-aware
   * truncation is used instead of the fixed message count limit.
   */
  contextWindowTokens?: number;
  /** Tokens to reserve for the model's response (default: 4096). */
  reserveTokens?: number;
  /**
   * Target model id — selects the per-provider tokeniser used by the
   * truncation logic. Without it we fall back to the legacy
   * chars / 3.5 heuristic.
   */
  modelId?: string;
  /**
   * Per-agent override for the message-count cap. When set, this
   * supersedes the platform default {@link MAX_HISTORY_MESSAGES} for
   * this turn only — the rolling-summary path already substitutes a
   * `[Conversation summary of N earlier messages]` block for anything
   * dropped, so older context survives via summary rather than verbatim.
   * `0` is meaningful: a fully-stateless agent that never re-sends
   * prior turns. `null`/`undefined` ⇒ use the platform default.
   */
  maxHistoryMessages?: number | null;
  /**
   * How many leading history rows the caller has already committed to
   * dropping, because the rolling summary covers them.
   *
   * The summary deliberately reaches **past** the message cap so it stays
   * reusable for several turns ({@link SUMMARY_LOOKAHEAD_MESSAGES}); the
   * boundary it reaches is the boundary the prompt has to drop at, or the
   * lookahead messages would appear both inside the summary and verbatim
   * below it. So this is a *floor*, combined with the cap's own floor by
   * `Math.max` — passing a smaller number than the cap requires can never
   * widen the window, and passing none leaves the cap in sole charge.
   *
   * Only the chat handler sets it: it is the one caller that knows what the
   * stored summary covers. See `.context/orchestration/chat.md`.
   */
  historyDropCount?: number;
  /**
   * How many of the dropped messages `conversationSummary` actually describes.
   *
   * Defaults to the full dropped count, which is correct on every normal path.
   * It is smaller in two cases, and in both the difference is a **coverage
   * gap**: the caller kept a stale summary because a fresh one could not be
   * produced, or token-budget truncation dropped more rows than the count-based
   * boundary the summary was built for.
   *
   * Worth a parameter because the label is a claim the model acts on. Saying
   * "summary of 16 earlier messages" over text describing 12 tells it the other
   * four are already accounted for; the uncovered remainder is announced as
   * omitted instead, which is true.
   */
  conversationSummaryCovers?: number;
  /**
   * Messages older than the first row of `history` that nothing describes — the
   * loaded window did not reach back to the summary's pin (or to the start of
   * the conversation). Announced to the model as omitted, so that a gap is never
   * silent. An upper bound: it counts every row, including the error markers a
   * read never shows. Defaults to none.
   */
  omittedBeforeHistory?: number;
}

/**
 * Compose an `LlmMessage[]` from the agent config, optional entity
 * context, prior conversation rows, and the new user turn.
 */
export function buildMessages(args: BuildMessagesArgs): LlmMessage[] {
  return buildMessagesAndBreakdown(args).messages;
}

/**
 * Where one built message came from (§127 t-1017). Lets a caller that is told
 * which messages held personal details tell whose they are: the agent's setup,
 * the stored summary, an earlier row (by its index in `history`), one of the
 * user's memories (by its index in `userMemories`), or this turn.
 */
export type MessageSource =
  | { kind: 'system_prompt' }
  | { kind: 'context' }
  /** The heading of the user's memories: fixed text, part of the setup. */
  | { kind: 'memories' }
  /** One of the user's memories, by its index in `userMemories` (t-1018). */
  | { kind: 'memory'; memoryIndex: number }
  | { kind: 'summary' }
  /** A line the builder writes itself: "[... N earlier messages omitted ...]". */
  | { kind: 'note' }
  | { kind: 'history'; historyIndex: number }
  | { kind: 'opening_turn' }
  | { kind: 'user_message' };

export interface BuildMessagesResult {
  messages: LlmMessage[];
  /** One per message, in the same order: where each came from. */
  sources: MessageSource[];
  /**
   * Per-section input-token breakdown for the initial LLM call. Does
   * not include `toolDefinitions` (those are passed separately by the
   * caller). Tokens are estimated via the configured tokeniser.
   */
  breakdown: InputBreakdown;
}

/**
 * Same as {@link buildMessages} but also returns an estimated breakdown
 * of the input-token usage attributed to each section (system prompt,
 * context block, user memories, conversation summary, history, user
 * message, attachments). The streaming handler forwards this breakdown
 * on the `done` SSE event so admin chat surfaces can explain why a
 * tiny user message can still cost hundreds of input tokens.
 */
export function buildMessagesAndBreakdown(args: BuildMessagesArgs): BuildMessagesResult {
  const modelId = args.modelId;

  // Compose persona / instructions / guardrails / brand voice into the
  // single system message. Order and section headers are owned by
  // `composeSections` in resolve-effective-prompt.ts so the workflow
  // `agent_call` path produces an identical system prompt.
  const systemPrompt = composeSections({
    persona: args.persona,
    systemInstructions: args.systemInstructions,
    guardrails: args.guardrails,
    brandVoiceInstructions: args.brandVoiceInstructions,
  });
  const messages: LlmMessage[] = [{ role: 'system', content: systemPrompt }];
  const sources: MessageSource[] = [{ kind: 'system_prompt' }];

  // A turn the agent opens (#474) carries no user text. Its content still counts
  // toward the token budget and still needs a part in the breakdown, so estimate
  // against whichever text this turn actually sends.
  const isOpeningTurn = !args.newUserMessage && !!args.openingTurn;
  const turnText = isOpeningTurn ? (args.openingTurn as string) : args.newUserMessage;

  const breakdown: InputBreakdown = {
    systemPrompt: makePart(systemPrompt, modelId),
    userMessage: makePart(turnText, modelId),
    totalEstimated: 0,
  };

  if (args.contextBlock) {
    messages.push({ role: 'system', content: args.contextBlock });
    sources.push({ kind: 'context' });
    breakdown.contextBlock = makePart(args.contextBlock, modelId);
  }

  if (args.userMemories && args.userMemories.length > 0) {
    // A heading, then one message per memory, so a refusal under `block` can
    // say which memory held personal details (§127 t-1018). The text is the
    // block the model was always sent, split at its lines; providers frame
    // each as a system message or block of its own. The breakdown counts the
    // joined text.
    const lines = args.userMemories.map((m) => `- ${m.key}: ${m.value}`);
    messages.push({ role: 'system', content: USER_MEMORIES_HEADING });
    sources.push({ kind: 'memories' });
    lines.forEach((line, memoryIndex) => {
      messages.push({ role: 'system', content: line });
      sources.push({ kind: 'memory', memoryIndex });
    });
    breakdown.userMemories = {
      ...makePart([USER_MEMORIES_HEADING, ...lines].join('\n'), modelId),
      count: args.userMemories.length,
    };
  }

  const history = args.history;

  // Resolve the message-count cap. Per-agent override wins; the platform
  // default applies when the agent leaves it unset. `0` is honoured —
  // a stateless agent gets no prior history (verbatim), only summary.
  const messageCap =
    typeof args.maxHistoryMessages === 'number' && args.maxHistoryMessages >= 0
      ? args.maxHistoryMessages
      : MAX_HISTORY_MESSAGES;

  // Two independent floors on how much of the front of the history has to go:
  // the cap ("at most this many verbatim rows") and whatever the caller's
  // rolling summary already covers. Whichever demands more wins; `history.length`
  // bounds both, so a caller that over-reports cannot slice past the end.
  let droppedCount = Math.min(
    history.length,
    Math.max(history.length - messageCap, args.historyDropCount ?? 0, 0)
  );
  let truncated = history.slice(droppedCount);

  // Token-aware truncation: if we know the context window, calculate
  // how much budget is available for history after accounting for
  // system messages, the new user message, and the response reserve.
  if (args.contextWindowTokens && args.contextWindowTokens > 0) {
    const reserveTokens = args.reserveTokens ?? 4096;
    const systemTokens = estimateMessagesTokens(messages, args.modelId);
    const userTokens = estimateMessagesTokens(
      [{ role: isOpeningTurn ? 'system' : 'user', content: turnText }],
      args.modelId
    );
    const historyBudget =
      args.contextWindowTokens -
      reserveTokens -
      systemTokens -
      userTokens -
      attachmentTokens(args, args.modelId);

    if (historyBudget > 0) {
      const historyMessages: LlmMessage[] = truncated.map((row) => ({
        role: normaliseRole(row.role),
        content: row.content,
        ...(row.toolCallId ? { toolCallId: row.toolCallId } : {}),
      }));
      const { droppedCount: tokenDropped } = truncateToTokenBudget(
        historyMessages,
        historyBudget,
        args.modelId
      );
      if (tokenDropped > 0) {
        droppedCount += tokenDropped;
        truncated = truncated.slice(tokenDropped);
      }
    } else {
      // No budget for history at all
      droppedCount += truncated.length;
      truncated = [];
    }
  }

  // A summary the caller passes is rendered whether or not any loaded row is
  // dropped: the handler loads from the summary's pin onward, so a summary can
  // describe rows older than every loaded one (#655). The caller decides when
  // one applies; omitting it is how a stored summary is ignored.
  const omittedBeforeHistory = Math.max(0, args.omittedBeforeHistory ?? 0);
  if (droppedCount > 0 || omittedBeforeHistory > 0 || args.conversationSummary) {
    // Split the dropped span into the part the summary describes and the part
    // nothing describes. Equal on every normal path — `summarised` is
    // `droppedCount` and the marker below never renders — so this is the same
    // prompt it always built, with the two failure modes told truthfully
    // instead of folded into an overstated count.
    const summarised = args.conversationSummary
      ? Math.min(args.conversationSummaryCovers ?? droppedCount, droppedCount)
      : 0;
    if (args.conversationSummary) {
      // A count only when the summary covers part of what is being dropped
      // here. Zero-with-text means it describes messages older than anything
      // still loaded — real context, but none of *this* span — and inventing a
      // number for it would be the same overstatement in the other direction.
      const heading =
        summarised > 0
          ? `[Conversation summary of ${summarised} earlier messages]`
          : '[Conversation summary of earlier messages]';
      const summaryBlock = `${heading}\n\n${args.conversationSummary}`;
      messages.push({ role: 'system', content: summaryBlock });
      sources.push({ kind: 'summary' });
      breakdown.conversationSummary = makePart(summaryBlock, modelId);
    }
    if (omittedBeforeHistory > 0) {
      // Between the summary (or the start) and the first loaded row. An upper
      // bound — see `omittedBeforeHistory` — so it says "up to".
      messages.push({
        role: 'system',
        content: `[... up to ${omittedBeforeHistory} earlier messages omitted ...]`,
      });
      sources.push({ kind: 'note' });
    }
    const unsummarised = droppedCount - summarised;
    if (unsummarised > 0) {
      // Emitted after the summary because these are the more RECENT of the
      // dropped messages: the summary covers a prefix, so the gap sits between
      // its boundary and the live window.
      messages.push({
        role: 'system',
        content: `[... ${unsummarised} older messages omitted for context window ...]`,
      });
      sources.push({ kind: 'note' });
    }
  }

  // Pre-scan: which `tool_call` ids actually have a tool-result row in
  // the kept history? Drives the per-assistant tool_calls filter so we
  // never advertise a call we can't answer.
  const respondedToolCallIds = new Set<string>();
  for (const row of truncated) {
    if (normaliseRole(row.role) === 'tool' && row.toolCallId) {
      respondedToolCallIds.add(row.toolCallId);
    }
  }

  // Forward emit pass.
  //
  // OpenAI's invariant: every `tool` message must be preceded — with no
  // intervening user/assistant turn — by an assistant message whose
  // `tool_calls` includes its `tool_call_id`. Violations produce HTTP
  // 400 ("messages with role 'tool' must be a response to a preceeding
  // message with 'tool_calls'"). Anthropic is similarly strict.
  //
  // Historic conversations can hold orphaned tool rows from two
  // sources: (a) the pre-fix `assistantText.length > 0` skip that
  // never persisted tool-call-only assistant turns, leaving downstream
  // tool rows with no preceding `tool_calls`; (b) per-turn cap aborts
  // that persisted an assistant tool_calls row but skipped tool
  // dispatch. The forward pass below repairs both by tracking the
  // rolling set of unanswered tool_call ids the most recent assistant
  // tool_calls promised; a tool row is only emitted if its id is in
  // that pending set.
  const pendingToolCallIds = new Set<string>();
  let historyChars = 0;
  let historyTokens = 0;
  let historyMessageCount = 0;
  for (const [j, row] of truncated.entries()) {
    const role = normaliseRole(row.role);
    const source: MessageSource = { kind: 'history', historyIndex: droppedCount + j };

    if (role === 'tool') {
      if (!row.toolCallId || !pendingToolCallIds.has(row.toolCallId)) {
        // Orphaned tool row — drop it.
        continue;
      }
      pendingToolCallIds.delete(row.toolCallId);
      messages.push({ role: 'tool', content: row.content, toolCallId: row.toolCallId });
      sources.push(source);
      historyChars += row.content.length;
      historyTokens += estimateTokens(row.content, modelId);
      historyMessageCount += 1;
      continue;
    }

    // Any non-tool message ends the current tool-loop window. Anything
    // left in `pendingToolCallIds` was an unfulfilled call from the
    // previous assistant turn — the assistant message was kept (it had
    // text content) but the responses never landed. Clear so a stale
    // id doesn't accidentally match a much-later tool row.
    pendingToolCallIds.clear();

    const rawToolCalls =
      role === 'assistant' && row.toolCalls && row.toolCalls.length > 0 ? row.toolCalls : null;
    const rowToolCalls = rawToolCalls
      ? rawToolCalls.filter((tc) => respondedToolCallIds.has(tc.id))
      : null;
    const hasToolCalls = rowToolCalls !== null && rowToolCalls.length > 0;

    // Skip empty-content assistant messages that have nothing to say —
    // persisted UI markers (e.g. `metadata.pendingApproval` carriers).
    // Anthropic's Messages API rejects content blocks with empty
    // strings, so leaving them in the LLM history breaks the next turn.
    //
    // Tool-call-only assistant turns (common for reasoning models) MUST
    // be retained even when `content` is empty: the following `tool`
    // role rows need their preceding `tool_calls` block.
    if (role === 'assistant' && (!row.content || row.content.length === 0) && !hasToolCalls) {
      continue;
    }

    if (role === 'assistant' && rowToolCalls && rowToolCalls.length > 0) {
      for (const tc of rowToolCalls) pendingToolCallIds.add(tc.id);
      messages.push({ role: 'assistant', content: row.content, toolCalls: rowToolCalls });
    } else {
      messages.push({ role, content: row.content });
    }
    sources.push(source);
    historyChars += row.content.length;
    historyTokens += estimateTokens(row.content, modelId);
    historyMessageCount += 1;
  }

  if (historyMessageCount > 0 || droppedCount > 0) {
    breakdown.conversationHistory = {
      tokens: historyTokens,
      chars: historyChars,
      messageCount: historyMessageCount,
      droppedCount,
    };
  }

  // A turn the agent opens has no user message at all: the content goes in as a
  // `system` instruction so the model is steered without the transcript
  // attributing words to the person. Attachments are meaningless here (nobody
  // uploaded anything), so this branch precedes the multimodal one.
  // `turnInstruction` keeps it in place for a provider that would otherwise
  // hoist it into the system prompt and leave the request ending on history.
  if (isOpeningTurn) {
    messages.push({ role: 'system', content: turnText, turnInstruction: true });
    sources.push({ kind: 'opening_turn' });
  } else if (args.attachmentParts && args.attachmentParts.length > 0) {
    messages.push({
      role: 'user',
      content: [{ type: 'text', text: args.newUserMessage }, ...args.attachmentParts],
    });
    sources.push({ kind: 'user_message' });
    breakdown.attachments = {
      tokens: attachmentTokens(args, modelId),
      count: args.attachmentParts.length,
    };
  } else if (!args.attachmentParts && args.attachments && args.attachments.length > 0) {
    const parts: ContentPart[] = [{ type: 'text', text: args.newUserMessage }];
    for (const attachment of args.attachments) {
      if (attachment.mediaType.startsWith('image/')) {
        parts.push({
          type: 'image',
          source: {
            type: 'base64',
            mediaType: attachment.mediaType,
            data: attachment.data,
          },
        });
      } else {
        parts.push({
          type: 'document',
          source: {
            type: 'base64',
            mediaType: attachment.mediaType,
            data: attachment.data,
          },
          name: attachment.name,
        });
      }
    }
    messages.push({ role: 'user', content: parts });
    sources.push({ kind: 'user_message' });
    breakdown.attachments = {
      tokens: args.attachments.length * ATTACHMENT_OVERHEAD_TOKENS,
      count: args.attachments.length,
    };
  } else {
    messages.push({ role: 'user', content: args.newUserMessage });
    sources.push({ kind: 'user_message' });
  }

  breakdown.totalEstimated =
    breakdown.systemPrompt.tokens +
    (breakdown.contextBlock?.tokens ?? 0) +
    (breakdown.userMemories?.tokens ?? 0) +
    (breakdown.conversationSummary?.tokens ?? 0) +
    (breakdown.conversationHistory?.tokens ?? 0) +
    (breakdown.attachments?.tokens ?? 0) +
    breakdown.userMessage.tokens;

  return { messages, sources, breakdown };
}

/**
 * What the turn's attachments are estimated to cost: a document sent as text
 * by its length, and a file sent as a file at the flat overhead.
 */
function attachmentTokens(
  args: Pick<BuildMessagesArgs, 'attachments' | 'attachmentParts'>,
  modelId: string | undefined
): number {
  if (!args.attachmentParts) return (args.attachments?.length ?? 0) * ATTACHMENT_OVERHEAD_TOKENS;
  let tokens = 0;
  for (const part of args.attachmentParts) {
    tokens +=
      part.type === 'text' ? estimateTokens(part.text, modelId) : ATTACHMENT_OVERHEAD_TOKENS;
  }
  return tokens;
}

/** Build a breakdown part for a single text chunk. Includes the raw text. */
function makePart(text: string, modelId: string | undefined): InputBreakdownPart {
  return {
    tokens: estimateTokens(text, modelId),
    chars: text.length,
    content: text,
  };
}

/**
 * Whitelist the four roles every provider understands. Unknown roles
 * are coerced to `'user'` with a warn so a corrupt DB row never
 * crashes the provider.
 */
function normaliseRole(role: string): LlmRole {
  switch (role) {
    case 'system':
    case 'user':
    case 'assistant':
    case 'tool':
      return role;
    default:
      logger.warn('buildMessages: unknown role, coercing to user', { role });
      return 'user';
  }
}
