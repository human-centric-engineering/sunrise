# Streaming Chat Handler

Platform-agnostic runtime that runs a single chat turn against an agent — load the agent, build the message array, stream from the LLM, dispatch any tool calls mid-stream, persist everything, and emit a typed `AsyncIterable<ChatEvent>`. Implemented in `lib/orchestration/chat/`.

The handler is the consumer of every prior orchestration slice: it calls `providerManager.getProvider`, `capabilityDispatcher.dispatch`, and `costTracker.logCost` around a persisted `AiConversation` + `AiMessage` record. **SSE framing happens in the API route layer** (Session 3.3), never here — the handler only yields plain events.

## Quick Start

```typescript
import { streamChat } from '@/lib/orchestration/chat';

for await (const event of streamChat({
  message: 'Explain the ReAct pattern',
  agentSlug: 'pattern-coach',
  userId: 'user-1',
  contextType: 'pattern',
  contextId: '1',
})) {
  switch (event.type) {
    case 'start':
      console.log('conversation', event.conversationId);
      break;
    case 'content':
      process.stdout.write(event.delta);
      break;
    case 'status':
      console.log('\n[status]', event.message);
      break;
    case 'capability_result':
      console.log('\n[tool]', event.capabilitySlug, event.result);
      break;
    case 'done':
      console.log('\n[done]', event.tokenUsage, event.costUsd);
      break;
    case 'error':
      console.error('\n[error]', event.code, event.message);
      break;
  }
}
```

`streamChat` is a thin wrapper around `new StreamingChatHandler().run(request)`. The iterator **always terminates cleanly** — every error path yields a final `{ type: 'error' }` event before returning, so consumers don't need try/catch around the loop.

## Public Surface

Everything is exported from `@/lib/orchestration/chat`:

| Export                                                                                    | Kind     | Purpose                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `streamChat`                                                                              | function | Convenience wrapper around `StreamingChatHandler.run`                                                                                                                     |
| `StreamingChatHandler`                                                                    | class    | Main handler. Instantiate and call `.run(request)` for multiple invocations                                                                                               |
| `ChatError`                                                                               | class    | Narrow error type with `code` + `message`, caught by the outer try                                                                                                        |
| `ChatRequest`                                                                             | type     | Input shape (see below)                                                                                                                                                   |
| `ChatStream`                                                                              | type     | Alias for `AsyncIterable<ChatEvent>`                                                                                                                                      |
| `MAX_TOOL_ITERATIONS`                                                                     | const    | Tool loop cap (currently `5`)                                                                                                                                             |
| `MAX_HISTORY_MESSAGES`                                                                    | const    | Platform default for the message-count history cap (currently `50`). Per-agent overridable via `AiAgent.maxHistoryMessages` — `null` ⇒ use this default, `0` ⇒ stateless. |
| `buildContext`                                                                            | function | Loads and frames entity context with a 60 s TTL cache                                                                                                                     |
| `invalidateContext`                                                                       | function | Drop a single cache entry after a mutating capability                                                                                                                     |
| `clearContextCache`                                                                       | function | Wipe the entire cache (tests and admin hooks)                                                                                                                             |
| `registerContextContributor`                                                              | function | Register a fork-owned prompt-context loader for a new `contextType` (see Context Builder)                                                                                 |
| `ContextRequest`                                                                          | type     | Per-request inputs threaded into `buildContext`/contributors: `{ userId? }` (per-user context + cache partition)                                                          |
| `registerGuardFloorContributor`                                                           | function | Register a fork-owned per-turn **minimum** mode for the inline input/output/citation guards (see Guard-floor seam)                                                        |
| `GuardKind` / `GuardMode` / `GuardFloors` / `GuardFloorRequest` / `GuardFloorContributor` | types    | Guard-floor seam types                                                                                                                                                    |
| `registerGuardEventContributor`                                                           | function | Register a fork-owned fire-and-forget observer for an inline guard firing (see Guard-events seam)                                                                         |
| `GuardEventContext` / `GuardEvent` / `GuardEventContributor`                              | types    | Guard-events seam types                                                                                                                                                   |
| `registerToolNarrower`                                                                    | function | Register a fork-owned per-turn choice of which of an agent's tools a person is offered; narrow-only, fails closed (see Tool-narrowing seam)                               |
| `ToolNarrowingRequest` / `ToolNarrower`                                                   | types    | Tool-narrowing seam types                                                                                                                                                 |
| `findResumableConversation`                                                               | function | Resolve a surface's most-recent-active conversation by `(userId, agentId, contextType, contextId)` (see Resuming a surface conversation)                                  |
| `ResumableConversationQuery`                                                              | type     | Input to `findResumableConversation`                                                                                                                                      |

`buildMessages` and the internal `PersistMessageParams` type are **not** re-exported — the public surface is deliberately small.

## `ChatRequest`

```typescript
interface ChatRequest {
  message?: string;
  agentSlug: string;
  userId: string;
  conversationId?: string;
  contextType?: string;
  contextId?: string;
  entityContext?: Record<string, unknown>;
  scope?: Record<string, string>;
  attachments?: { name: string; mediaType: string; data: string }[];
  requestId?: string;
  visitorId?: string;
  signal?: AbortSignal;
  includeTrace?: boolean;
  costLogMetadata?: Record<string, unknown>;
  messageMetadata?: Record<string, unknown>;
  openingTurn?: { content: string };
}
```

- Omit `conversationId` to create a new `AiConversation` — `contextType` and `contextId` are persisted on the row at creation time only.
- Supply `conversationId` to continue an existing conversation. Mismatched `userId` / `agentId` → `conversation_not_found`.
- `entityContext` is opaque to the handler — it's passed straight through to `CapabilityContext.entityContext` so capabilities can read it.
- `scope` is opaque to the handler — it's threaded straight through to `CapabilityContext.scope` (a generic carrier; core reads no keys). Absent and inert in vanilla Sunrise.
- `requestId` is a correlation ID for structured log tracing. When provided, the handler creates a scoped logger via `logger.withContext({ requestId })` so all log entries from the chat turn are traceable. The chat stream route extracts this from the `x-request-id` header automatically.
- `signal` is forwarded into every `provider.chatStream` call.
- `includeTrace` is the admin-only opt-in for inline tool-call diagnostics. See [Inline trace annotations](#inline-trace-annotations-admin-only) below.
- `costLogMetadata` is merged into every `AiCostLog.metadata` row the call writes. Not inspected by the handler — a pass-through marker for analytics (the evaluation batch worker uses it to tag rows by role).
- `messageMetadata` is stored on the `AiMessage` row this turn creates, under `MessageMetadata.app`. See [Agent-opened turns and app metadata](#agent-opened-turns-and-app-metadata) below.
- `openingTurn` runs a turn the **agent** opens, with no user message. See the same section.

## `ChatEvent` Lifecycle

All events are defined in `types/orchestration.ts`. Every turn produces this ordered sequence (zero or more `content` in place of `content*`):

```
start → [warning]? → content* → [content_reset → content*]? → [status → capability_result → (content* | done)]* → [citations]? → (done | error)
```

`warning` and `content_reset` can appear at any point in the sequence; the diagram above shows their most common positions.

Concretely:

1. **`start`** — always emitted first, once the user message has been persisted and the conversation resolved. Carries `conversationId`, and `messageId` for the persisted user message. `messageId` is **absent** on an agent-opened turn, which persists no user row — see [Agent-opened turns and app metadata](#agent-opened-turns-and-app-metadata).
2. **`content`** — zero or more. One per `text` chunk from the provider. The `delta` is the incremental text; concatenate for the full assistant message.
3. **`status`** — emitted before each LLM turn (`Thinking...` for the first, `Processing tool results...` for follow-ups) and before dispatching a tool call (e.g. `Executing search_knowledge_base`).
4. **`capability_result`** — emitted after the dispatcher resolves. Carries `capabilitySlug` and the raw `CapabilityResult` object (including any `success: false` gates like `requires_approval`). For citation-producing capabilities (currently `search_knowledge_base`), each result item is augmented with a `marker: number` field — see [Citations](#citations) below.
5. **Loop or terminate** — if the `CapabilityResult.skipFollowup` flag is true, emit `done` and return. Otherwise the handler rebuilds the message array with `assistant` + `tool` turns appended and runs another LLM turn. Up to `MAX_TOOL_ITERATIONS` turns per request.
6. **`citations`** — emitted once at the end of the turn (just before `done`) when at least one citation-producing tool returned results. Carries the full `Citation[]` envelope keyed by the markers that appear in the assistant text. Skipped when no citations were produced.
7. **`done`** — terminal. Carries `tokenUsage` (sum for the final turn), `costUsd` (final turn cost only), `provider` (the resolved provider slug, useful when fallback activated), `model` (the model id used), and `finishReason` (optional) — why the provider stopped on the **final** turn of the tool loop.

   `finishReason: 'length'` means the assistant text is a **fragment cut off at the token cap**, not a complete answer. It exists because a consumer that parses the text otherwise cannot tell "the model produced the wrong shape" from "the model was interrupted mid-shape", and reports the second as the first — which is exactly what the evaluation judge did, recording `score: null, reasoning: "not valid JSON"` for a judge that had merely run out of tokens (#594). Optional and additive: absent when the provider reports nothing. `drainStreamChat` surfaces it on `DrainResult` for non-SSE callers.

8. **`error`** — terminal alternative. Carries a stable `code` and user-safe `message`. See "Error codes" below.
9. **`warning`** — non-terminal, may appear at any point. Carries `code` and `message`. Codes: `budget_warning` (agent at ≥80% spend), `input_flagged` (input guard detected a pattern), `output_flagged` (output guard detected a pattern), `citation_missing` / `citation_hallucinated` (citation guard detected a violation in `warn_and_continue` mode), `provider_retry` (falling back to next provider), `tool_not_advertised` (the model asked for a tool the agent was never offered this turn — refused before dispatch, and also emitted as the `capability.refused_not_advertised` hook event), `tool_unavailable` (the repeated-failure circuit breaker skipped a tool). Clients should display transiently and clear when the stream ends. **The embed widget currently drops `warning` frames entirely** — its event dispatch handles `start` / `content` / `content_reset` / `status` / `citations` / `approval_required` / `error` / `done` and nothing else — so every code above is admin-surface-only today. That predates the codes added for #488 and applies to all of them equally; it is worth knowing before relying on a warning reaching an end user.
10. **`content_reset`** — emitted when the provider fallback activates mid-stream. Carries `reason: 'provider_fallback'`. **Clients must discard all buffered `content` deltas** received before this event and start accumulating fresh. Discard any buffered `reasoning` deltas too.
11. **`reasoning`** — admin-only, sent only when the request sets `includeTrace`. Carries `delta`: readable text of the model's reasoning, before or between `content` deltas. Claude sends a summary of its thinking (the adapter asks for `display: 'summarized'`), and OpenAI-compatible providers send their `reasoning_content` / `reasoning` deltas. OpenAI's own models send nothing here: Chat Completions does not return their reasoning summaries. When a tool loop makes more than one LLM call, the first delta of each later call starts with a blank line (`\n\n`). See [Reasoning summary](#reasoning-summary-admin-only).

## Pre-token latency

Before the first `content` event, `runInner` does several database reads. The mutually independent ones — the entity context block (`buildContext`), per-user memories (`aiUserMemory.findMany`), and capability definitions (`getCapabilityDefinitions`) — run concurrently in one `Promise.all`, so their round trips overlap instead of stacking (#449). This matters most on serverless, where the app→Postgres round trip is paid per query. `capabilityDefinitions` is not consumed until the tool loop; it is hoisted into the batch because nothing in between affects it.

The genuinely dependent reads stay sequential: cap settings → `loadOrCreateConversation` → the history read (`resolvePin` then `loadHistoryFromPin`, or `loadNewestHistory` with no pin) → the message count (only when `maxMessagesPerConversation` is set) → the user-message persist (skipped on an [agent-opened turn](#agent-opened-turns-and-app-metadata)). They chain on the conversation id, and the order is load-bearing: history is loaded before the new user message is written. Adding a read to the batch that depends on the resolved prompt or the built messages would be a reordering, not a scheduling change.

## Agent-opened turns and app metadata

Two `ChatRequest` fields exist for apps that drive a conversation rather than
just relay someone typing. Both are **fork-facing**: no HTTP route forwards
them, and they are absent from `chatStreamRequestSchema`,
`consumerChatRequestSchema` and the embed schema. The only callers are
in-process — your own server code calling `streamChat` directly, and the
evaluation drain.

### `openingTurn` — a turn the agent opens

```typescript
await streamChat({
  agentSlug: 'coach',
  userId,
  openingTurn: { content: 'Greet them and ask what they want to work on.' },
  messageMetadata: { synthetic: true, trigger: 'session-start' },
});
```

`message` may be omitted when `openingTurn` is set. What changes:

|                        | Normal turn                      | Opening turn                                                                                                       |
| ---------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `role:'user'` row      | persisted                        | **none**                                                                                                           |
| `start.messageId`      | present                          | **absent**                                                                                                         |
| `message.created` hook | fires for `user` and `assistant` | `assistant` only                                                                                                   |
| Model sees the text as | `user`                           | **`system`** (Anthropic: a last user turn headed as an app instruction — see below)                                |
| Injection scanner      | runs                             | **skipped** — the text is composed by your own server, and scanning it would flag an app instructing its own agent |
| Conversation title     | derived from `message`           | derived from the opener                                                                                            |

`message` wins if both are supplied: the person's own words are the turn, and
the opener is ignored rather than prepended.

**On Anthropic** the opener cannot stay a `system` message: the provider moves
system messages into the request's `system` field, and Anthropic only accepts
a user turn last. The message-builder marks it `turnInstruction: true`, and
the provider sends it in place as a user turn headed
`[Instruction from the application, not a message from the user]`. Before
sending, the provider re-words any copy of that heading in a user message's
text (`(typed by the user: ...)`) or in a tool result
(`(written in a tool result: ...)`), so the heading as written comes only from
the opener. Matching ignores case, spacing, full-width characters, zero-width
characters and soft hyphens; it accepts any of `[ ( 【 〔 〖` or no bracket at
all, a missing second clause, and a heading split across adjacent text parts.
It is a pattern, not a guarantee: look-alike letters from other alphabets
(Cyrillic `о` for `o`) and text inside a PDF document are not checked. If history
ends on a tool call with no reply after it (a `skipFollowup` capability such
as `run_workflow` pending approval) and the request thinks, that call and its
results are sent as a text note on the assistant turn
(`[Called run_workflow; result: {...}]`) instead, since thinking blocks are
not persisted and Anthropic would read the opener as continuing that turn. The
note keeps the model from repeating a call that already ran. Without thinking
the call is sent as it is. Nothing about the stored transcript changes.

**A turn must carry something.** `message`, `openingTurn.content`, or at least
one attachment — a request with none of the three is rejected with
`invalid_request`. Attachments count because the embed surface accepts an empty
`message` when files are attached (a photo with no caption). An attachment-only
turn is a _user_ turn with empty text, not an opener: the `role:'user'` row is
still written, carrying the files.

**The skipped injection scan is why these fields are not on the wire.** If a
route ever forwards `openingTurn` from a request body, untrusted text reaches
the model as an unscanned `system` message. Keep the field server-side.

### `messageMetadata` — caller metadata on the message row

Stored verbatim on the `AiMessage` row this turn creates, under
`MessageMetadata.app`. Namespaced under one key so it can never collide with a
platform field, including one a future release adds. The handler never inspects
it.

Distinct from `costLogMetadata`, which lands on `AiCostLog`. Use
`messageMetadata` when a consumer reading the _transcript_ needs to know why the
turn happened — a scheduled check-in, a replay, an agent-initiated follow-up.
Together with `openingTurn` it replaces detecting synthetic turns by matching a
sentinel string against the message text.

## Voice input (transcription)

End-users can dictate messages instead of typing. The chat surfaces (admin `AgentTestChat` and the embed widget) record audio via `MediaRecorder`, POST it to a transcribe endpoint, and put the resulting text into the input field. The chat send path itself is unchanged — voice input produces a regular user message.

**Flow:**

```
mic button click
   → MediaRecorder.start()
   → user speaks
   → mic button click again (or 3-min auto-stop)
   → MediaRecorder.stop()
   → POST audio blob → transcribe endpoint
   → endpoint resolves agent, picks audio provider, calls provider.transcribe()
   → returns { text, durationMs }
   → input field is populated with text
   → user clicks Send (or edits, then sends)
   → standard chat send path (POST /chat/stream)
```

**Endpoints:**

- Admin: `POST /api/v1/admin/orchestration/chat/transcribe` (session auth, multipart). See `.context/api/orchestration-endpoints.md`.
- Embed: `POST /api/v1/embed/speech-to-text` (embed-token auth, multipart). See `.context/api/consumer-chat.md`.

Both gate on `AiAgent.enableVoiceInput && AiOrchestrationSettings.voiceInputGloballyEnabled`. The embed surface additionally requires an audio-capable provider before exposing the mic button — surface in the `voiceInputEnabled` field of `/widget-config`.

**Provider routing:** capability-based via `getAudioProvider()` in `lib/orchestration/llm/provider-manager.ts`. See `.context/orchestration/llm-providers.md` for the routing semantics and `.context/orchestration/meta/architectural-decisions.md` (ADR 3.7a) for why this is separate from `TaskIntent`.

**Audio retention:** none. Bytes flow request → provider → discard; only the transcript is persisted (as a normal user message).

**Cost tracking:** `CostOperation = 'transcription'` rows on `AiCostLog`, priced per-minute (`WHISPER_USD_PER_MINUTE = 0.006`) using `durationMs` reported by the provider. See `.context/orchestration/cost-tracking.md`.

## Image and PDF input

End users can attach images (JPEG/PNG/WebP/GIF) and PDFs to a chat turn. Attachments are sent inline on the standard `POST /chat/stream` body as base64-encoded `ChatAttachment` entries; the streaming-chat path is the same as text-only chat. The attachment data is passed straight to the LLM as `ContentPart[]` parts and discarded — only the agent's text response is persisted.

**Three orthogonal gates run in `streaming-handler.ts` before any provider invocation:**

1. **Per-agent toggle.** `AiAgent.enableImageInput` (images) and `AiAgent.enableDocumentInput` (every attachment that is not an image: PDFs, and the text, CSV, markdown and DOCX files that go to the model as text). Default off, surfaced as toggles in the admin agent form. Failure emits SSE `IMAGE_DISABLED` / `PDF_DISABLED`.
2. **Org-wide kill switch.** `AiOrchestrationSettings.imageInputGloballyEnabled` and `AiOrchestrationSettings.documentInputGloballyEnabled`. Default on. Failure emits the same `*_DISABLED` codes with a platform-wide message.
3. **Model capability.** `assertModelSupportsAttachments(providerSlug, modelId, kinds)` in `lib/orchestration/llm/provider-manager.ts` checks `AiProviderModel.capabilities` for `'vision'` (image input) and/or `'documents'` (native PDF input). Throws `CAPABILITY_NOT_SUPPORTED`, mapped to `IMAGE_NOT_SUPPORTED` / `PDF_NOT_SUPPORTED` SSE events with copy referencing model selection. Distinct from `'image'` (image generation, storage-only).

The route layer adds two more guards in front of the handler:

- **Rate limit.** `imageLimiter` (20 req/min) keyed `image:user:${userId}` for both admin and consumer routes. Shared bucket across surfaces so a single user cannot abuse images by switching admin/consumer/embed.
- **Magic-byte validation.** `validateImageMagicBytes()` (from `lib/storage/image.ts`) for `image/*` and `validatePdfMagicBytes()` for `application/pdf`. Mismatch returns 415 `IMAGE_INVALID_TYPE` before reaching the orchestration handler.

**Validation caps** (in `lib/validations/orchestration.ts`): per-attachment ≤ `MAX_CHAT_ATTACHMENT_BASE64_CHARS = 7_500_000` (~5 MB binary, Anthropic-safe); per-turn combined ≤ `MAX_CHAT_ATTACHMENT_COMBINED_BASE64_CHARS = 37_500_000` (~25 MB); max 10 attachments per turn. Combined cap enforced by `chatAttachmentsArraySchema.superRefine`.

**Capability seeding.** Capability assignment lives on `AiProviderModel.capabilities` and is admin-curated. The 009-provider-models seed assigns `'vision'` to multimodal chat models across the seeded provider catalogue, and `'documents'` to the rows whose upstream provider accepts inline PDF input today — currently Anthropic Claude 4.x (native `document` block), OpenAI GPT-4o family + GPT-4.1 + GPT-5 (Chat Completions `file` content part, since late 2024), Azure GPT-4o (mirrors OpenAI), Bedrock Claude, and OpenRouter (best-effort — passes through to whichever upstream the auto-router picks). Gemini, Grok, Mistral and the other OpenAI-compatible hosts remain off until their adapters accept the relevant wire format. Operators can add or remove the capability per row from the matrix. Models without the required capability are rejected at the gate with `IMAGE_NOT_SUPPORTED` / `PDF_NOT_SUPPORTED` rather than silently dropped, so end-users get a clear "switch the model" prompt instead of an assistant that pretends to have read the attachment.

**Form-level constraint (Phase 6).** The agent form's image and document toggles in the Model tab are disabled when the currently-selected model lacks the corresponding capability. The toggle's saved value is preserved across model swaps — switching back to a compatible model restores the operator's previous intent. Models that aren't in the provider-models matrix (registry-only entries) fall through to "enabled" so operators aren't locked out of working configurations the matrix hasn't been told about. The runtime gate is still the authoritative check.

**Attachment retention:** none. Bytes flow request → provider → discard; only the user's text becomes a persisted `AiMessage`.

**Cost tracking:** `CostOperation = 'vision'` rows on `AiCostLog`, flat per-attachment via `calculateAttachmentCost(imageCount, pdfCount)` — `IMAGE_USD_PER_IMAGE = 0.001275` and `PDF_USD_PER_PDF = 0.005`. Per-modality counts stamped into the row's metadata. One row per turn, fired right after the user message persists (before any LLM call) since the platform overhead is per-attachment, not per-completion. Per-token chat cost still rolls up under separate `chat` rows on the same conversation.

## Citations

When the LLM grounds a response in retrieved knowledge, the handler accumulates a turn-level citations envelope and surfaces it through three channels:

1. **The LLM** sees a `marker: number` field on each tool-result item it consumes. The tool description instructs the model to cite via `[N]` syntax (e.g. `"the deposit must be protected within 30 days [1]"`). Markers are monotonic across the entire turn — if `search_knowledge_base` is called twice, the second call's markers continue from the first call's last value.
2. **The SSE client** receives a `citations` event with the typed `Citation[]` envelope. Each entry carries `marker`, `chunkId`, `documentId`, `documentName`, `section`, `excerpt`, `similarity`, optional `patternNumber` / `patternName`, and the hybrid scores (`vectorScore`, `keywordScore`, `finalScore`) when running in hybrid search mode.
3. **The persisted assistant message** carries the same envelope on `metadata.citations` so the trace viewer can render the citation panel post-hoc.

Currently `search_knowledge_base` is the only citation-producing capability; the registry list lives in `lib/orchestration/chat/citations.ts#CITATION_PRODUCING_SLUGS`. Adding a new capability to the set is a one-line change once its result envelope matches the expected shape.

Citations are attached only to the **terminal** assistant message (the one that contains the `[N]` markers). Interim tool-call turns do not carry citations because the LLM has not yet produced grounded text.

### Retrieval is tool-driven, not prompt injection

A common misconception: that knowledge is "injected into the prompt when relevant." It is not. Chat-time knowledge use is **purely agentic** — the model decides whether to call `search_knowledge_base`, and the retrieved chunks come back to it as a **`tool`-role message** on the next turn, the same way any function-call result does:

```ts
// streaming-handler.ts — after dispatching the tool, the result is appended
// to the message array and the LLM is re-invoked with it on the next turn:
messages = [
  ...messages,
  { role: 'assistant', content: assistantText, toolCalls: [tc] }, // the model's search request
  { role: 'tool', content: JSON.stringify(augmentedResult), toolCallId: tc.id }, // ← chunks the model now reads
];
```

Consequences worth internalising:

- **The LLM does see the full chunk text** (plus the injected `[N]` markers) — that is what lets it write a grounded answer and cite sources.
- **Nothing relevant is auto-pasted into the system prompt.** A turn where the model never calls the tool uses _none_ of the knowledge base, no matter how relevant a document might have been. `knowledgeAccessMode` (`full` / `restricted`) only gates _which_ documents the tool may search — it does not trigger retrieval.
- **Retrieval can be _forced_, but it is still tool-based.** A per-agent `knowledgeRetrievalMode` (`model` / `first_turn` / `every_turn` / `keywords` — see [knowledge.md](./knowledge.md#when-the-agent-searches-retrieval-policy)) can pin `toolChoice: { name: 'search_knowledge_base' }` on the first LLM iteration so the model _must_ search. The results still arrive as a `tool` message, not as a prompt block — forcing changes _whether_ the search happens, not _how_ the chunks reach the model.
- **One genuine injection exists, and it is not general KB search.** When a request carries `contextType: 'pattern'` + `contextId` (the Learning Lab advisor viewing a specific pattern), `buildContext` pastes that one entity's detail in as a locked system message. That is request-scoped, entity-specific context — distinct from `search_knowledge_base` over the whole corpus — and it does not produce `[N]` citations.
- Workflows can do explicit RAG via the `rag_retrieve` step, but that too is manual interpolation into a downstream step's prompt, not automatic injection.

### Sources panel: retrieved vs used, and match score

Admin chat surfaces (Learning Lab advisor/quiz, the agent test tab, the trace viewer, the eval runner) render the `Citation[]` envelope as a collapsible **Sources** panel (`CitationsList` in `components/admin/orchestration/chat/message-with-citations.tsx`). The panel distinguishes three things, each with an honest, bounded meaning:

| Signal          | Where                                                                            | What it means                                                                                                   | Limit                                                                                                                            |
| --------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **Retrieved**   | every row in the list; toggle count `Sources (N retrieved)`                      | the chunk was returned by the search and handed to the model                                                    | retrieval ≠ usage                                                                                                                |
| **Match score** | `NN% match` per row + `best match NN%` on the toggle                             | `finalScore ?? similarity` as a clamped percent — how closely the chunk matched the query                       | cosine scores aren't calibrated across embedding models; compare _relative_ to each other, not against a fixed threshold         |
| **Used**        | `Used` badge on a row; uncited rows dimmed; toggle reads `Sources (X used of Y)` | the model cited the chunk via `[N]` in its answer (`getCitedMarkers` intersects body markers with the envelope) | a lower bound — the model may have leaned on a chunk without citing it, and there is no per-token attribution to prove otherwise |

The panel also carries a one-line caption restating the tool-driven mechanism so operators reading a single turn understand why a turn with no tool call shows no sources.

**Why no "did it actually shape the answer" score here.** Beyond citations there is no deterministic attribution. The two proxies — an LLM groundedness/faithfulness judge (see [evaluation metrics](./evaluation-metrics.md)) and on/off ablation via the [experiments](./experiments.md) framework — live in the evaluation surfaces, not live chat, because both add cost/latency or require a second run. The live panel deliberately surfaces only what is observable for free: _was the tool called, did it find anything relevant (match score), and what did the model explicitly cite (used)._

## Inline trace annotations (admin only)

Internal admin chat surfaces — the Learning Lab pattern advisor and quiz, the agent test tab on the agent edit form, the evaluation runner — display _why_ a response was produced: which capabilities the model invoked, with what arguments, at what latency, and whether each call succeeded. The diagnostic strip renders under each assistant bubble (small grey text, collapsible to per-tool cards) and is also rehydrated post-hoc by the conversation trace viewer.

**Opting in.** The chat request takes a new `includeTrace?: boolean` flag (`ChatRequest` in `lib/orchestration/chat/types.ts`). Default `false`. The admin streaming route — `app/api/v1/admin/orchestration/chat/stream/route.ts` — forwards the client's choice. Consumer routes (`/api/v1/chat/stream`, `/api/v1/embed/chat/stream`) never set the flag, so consumer event payloads keep their existing shape.

**Event shape additions** (additive — old clients ignore them):

```ts
| {
    type: 'capability_result';
    capabilitySlug: string;
    result: unknown;
    trace?: ToolCallTrace; // present iff includeTrace was set
  }
| {
    type: 'capability_results';
    results: Array<{ capabilitySlug: string; result: unknown; trace?: ToolCallTrace }>;
  }
```

`ToolCallTrace` (defined in `types/orchestration.ts`):

| Field           | Source                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------- |
| `slug`          | Capability slug, e.g. `search_knowledge_base`                                                     |
| `arguments`     | Validated args passed to `capabilityDispatcher.dispatch`                                          |
| `latencyMs`     | `Date.now() - dispatchStart` (per-call for the single branch, batch-wide for the parallel branch) |
| `success`       | Derived from `CapabilityResult.success`                                                           |
| `errorCode`     | `CapabilityResult.error.code` when present                                                        |
| `resultPreview` | First ~480 chars of `JSON.stringify(result)` — keeps the persisted JSON column compact            |

**Provider web search.** A web search the provider ran itself (an agent with `providerTools.webSearch`, see [llm-providers.md](./llm-providers.md#provider-tools-web-search)) is never dispatched, so the handler reads it from the turn's replayable blocks (`providerToolTraces()`, `lib/orchestration/chat/provider-tool-traces.ts`) and adds one `ToolCallTrace` per search to the same list: slug `provider:web_search`, the query as `arguments`, `latencyMs` 0 (the provider reports none per search), `costUsd` 0.01 on a search that succeeded, and the result titles and URLs as `resultPreview`. On OpenAI there is one per `web_search_call` item: its `action` without the sources as `arguments`, the source URLs as `resultPreview`, and `costUsd` only on a `search` action that didn't fail. The `open_page` and `find_in_page` steps a reasoning model takes are listed too, unbilled. A code run the provider made (an agent with `providerTools.codeExecution`) is listed the same way, with slug `provider:code_execution`: the command or code as `arguments`, its measured run time as `latencyMs`, success from the exit code on Anthropic (`exit_N` otherwise), and on OpenAI from the item's status, with a Python traceback in its output read as a failure (`exception`), since OpenAI reports no exit code, and what it printed as `resultPreview`, ending with `Files made (not delivered): <names>` when it made any. A run has no `costUsd` of its own: its container is billed per reply with a 5-minute minimum, so the cost is on the call's cost row. A message's provenance keeps at most `MAX_PROVENANCE_CAPABILITY_CALLS` (64) traces, the read schema's limit. A longer list is fitted by `fitToolCallTraces()`, which drops provider runs from the end first, keeping the dispatched capabilities. On `includeTrace` each is also streamed as a `capability_result` with its slug; without it, only the persisted record carries it.

**Persistence.** When `includeTrace: true`, the streaming handler also writes the accumulated `ToolCallTrace[]` onto the _terminal_ assistant message's `metadata.toolCalls`. The conversation trace viewer reads this through `messageMetadataSchema` and renders the same `<MessageTrace>` component used live. Pre-trace conversations have no `toolCalls` field and the strip is simply absent — no migration required.

**Wire-format guarantee.** The consumer route does not thread `includeTrace` into `streamChat`, even if a client sets the flag in its POST body. A regression test in `tests/unit/app/api/v1/chat/stream/route.test.ts` locks this in: a body with `includeTrace: true` must result in `streamChat()` being called without that field. If you add a new consumer-facing chat surface, follow the same pattern — leave the flag unset.

**Client integration.** The shared admin parser (`components/admin/orchestration/chat/chat-events.ts`) validates every SSE block through a discriminated-union Zod schema so the new `trace` field arrives strongly typed. UI consumers should never reach into `parseSseBlock`'s `data: Record<string, unknown>` for trace fields; route them through `parseChatStreamEvent()` instead.

### Reasoning summary (admin-only)

Providers yield the model's readable reasoning as `{ type: 'reasoning', text }` stream chunks. The streaming handler forwards each one as a `reasoning` event only when `includeTrace` is set, so consumer and embed streams never carry it.

Whether or not `includeTrace` is set, the handler collects each LLM call's reasoning text and saves it as `metadata.reasoningSummary` on the assistant message written for that call. A turn that loops through tools therefore has one summary per assistant row. A provider fallback clears the text along with the content. Only the normal assistant-message write saves the summary; the budget, approval and error paths do not. The consumer messages route returns no metadata, so the saved text stays admin-only. Message metadata is part of the subject export and is erased with its conversation.

This is the readable summary only. The signed thinking blocks that a Claude tool loop replays are separate (`LlmMessage.reasoning`; see [LLM providers](./llm-providers.md)).

### Input-token breakdown on the `done` event

When `includeTrace: true`, the streaming handler also attaches an `inputBreakdown` field to the terminal `done` event so admin chat surfaces can explain why a turn consumed `usage.input_tokens` tokens — not just the total. The breakdown is per-section text-token attribution plus a single reconciliation row.

```ts
| {
    type: 'done';
    tokenUsage: TokenUsage;
    costUsd: number;
    provider?: string;
    model?: string;
    inputBreakdown?: InputBreakdown; // present iff includeTrace was set
  }
```

`InputBreakdown` (defined in `types/orchestration.ts`):

| Field                 | Required | Source                                                                                                                                                                                                                               |
| --------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `systemPrompt`        | Yes      | `estimateTokens` on the resolved system prompt (+ brand-voice block if any)                                                                                                                                                          |
| `userMessage`         | Yes      | `estimateTokens` on the new user message                                                                                                                                                                                             |
| `contextBlock`        | No       | `estimateTokens` on the `[Entity context]` block when one was framed                                                                                                                                                                 |
| `userMemories`        | No       | `estimateTokens` on the `[User memories]` block plus a `count` chip                                                                                                                                                                  |
| `conversationSummary` | No       | `estimateTokens` on the rolling summary when it was emitted instead of verbatim history                                                                                                                                              |
| `conversationHistory` | No       | Sum of per-message text tokens with `messageCount` + `droppedCount` chips                                                                                                                                                            |
| `toolDefinitions`     | No       | For OpenAI models, `countOpenAiToolDefinitionTokens` formats tools as a TypeScript namespace declaration and counts the formatted body (`+ 5` envelope adjustment). For other providers, `JSON.stringify(toolDefinitions)` length    |
| `attachments`         | No       | Flat `ATTACHMENT_OVERHEAD_TOKENS` per attachment plus a `count` chip (vision tokens are charged dynamically per tile and absorbed by `framingOverhead` below)                                                                        |
| `framingOverhead`     | No       | **Reconciliation row.** `usage.inputTokens − sum(other sections)`. Captures per-message scaffolding, tool envelope, assistant priming, tool-call history wrappers, vision tokens, and tokeniser drift the local sum cannot attribute |
| `totalEstimated`      | Yes      | After reconciliation, this equals `usage.inputTokens` exactly. Before reconciliation (or when `usage` is unavailable) it's the local-estimator sum                                                                                   |

**Reconciliation contract.** `buildDoneEvent` in `streaming-handler.ts` calls `reconcileBreakdownToActual(breakdown, usage.inputTokens)` before emitting the event. This guarantees the popover total always matches the model's reported number — any drift between the section sums and `usage.input_tokens` lands in the labelled `framingOverhead` row rather than leaving the operator to wonder where the missing tokens went. When `usage` is absent (e.g. the LLM call failed before reporting usage), reconciliation is a no-op and `totalEstimated` stays as the local sum.

**OpenAI tool-definition counter.** `lib/orchestration/chat/openai-token-counter.ts` exports `countOpenAiToolDefinitionTokens(tools, modelId)` and the helper `formatToolsForOpenAi`. OpenAI doesn't tokenise raw JSON for tool schemas — internally each tool is reformatted as `type funcName = (_: { … }) => any;` inside a `namespace functions { … }` block, then tokenised. The counter mirrors that format and uses `pickEncoder` to route to `o200k_base` for gpt-4o / gpt-4.1 / o-series and `cl100k_base` for older gpt-4 / gpt-3.5. For non-OpenAI providers the streaming handler falls back to the raw JSON estimate — any residual drift is captured by `framingOverhead`.

**Client integration.** The breakdown is rendered by `<InputBreakdownList>` inside the assistant meta-strip's `'inputs'` panel (see `.context/admin/orchestration-chat-interface.md`). The same Zod discriminated union in `chat-events.ts` validates the wire shape — `inputBreakdownSchema` matches the type table above.

## In-chat approvals

When an agent calls the `run_workflow` capability and the workflow pauses on a `human_approval` step, the chat handler surfaces the pause inline so the end user can Approve or Reject without leaving the conversation.

Sequence on a paused workflow:

```
start → content* → status (Executing run_workflow) → capability_result
      → approval_required → done
```

1. The `run_workflow` capability returns `{ status: 'pending_approval', executionId, stepId, prompt, expiresAt, approveToken, rejectToken }` with `skipFollowup: true`.
2. The streaming handler emits a new `approval_required` ChatEvent carrying the same `PendingApproval` payload (`types/orchestration.ts:PendingApproval`).
3. A synthetic empty-content assistant message is persisted with `metadata.pendingApproval` set on the `AiMessage` row. **Note:** today's `<ChatInterface>` and the embed widget do NOT load conversation history on mount, so a hard reload of the chat loses the card even though the marker persists in the DB. The persistence is in place for future history-load paths, audit (the trace viewer renders the metadata raw), and the admin conversations detail view. Closing the gap is a separate piece of work.
4. `done` fires with the partial-turn cost. **No LLM follow-up turn races the user click** — the next turn is initiated by the user submitting a follow-up message.

The chat surface (admin chat or embed widget) renders an Approve / Reject card from the event and POSTs to the channel-specific public endpoint with the matching token:

| Surface       | Approve URL                                         | Reject URL       | `actorLabel`     |
| ------------- | --------------------------------------------------- | ---------------- | ---------------- |
| Email / Slack | `/api/v1/orchestration/approvals/:id/approve`       | `…/reject`       | `token:external` |
| Admin chat    | `/api/v1/orchestration/approvals/:id/approve/chat`  | `…/reject/chat`  | `token:chat`     |
| Embed widget  | `/api/v1/orchestration/approvals/:id/approve/embed` | `…/reject/embed` | `token:embed`    |

The `actorLabel` is **server-set** by the route hit, never trusted from a body field. CORS is per-channel: same-origin only for `/chat`, allowlist (orchestration setting `embedAllowedOrigins`) for `/embed`, none for the legacy email/Slack route.

After a successful POST, the card polls `GET /api/v1/orchestration/approvals/:id/status?token=…` (token-authenticated, permissive CORS) until the execution reaches a terminal state, then submits a synthesised follow-up message such as `"Workflow approved. Result: { ... }"` so the LLM gets a fresh turn carrying the workflow output.

The chat / embed approve routes call `resumeApprovedExecution` in the background after the approval action succeeds, kept alive past the response by `after()` (t-846), so the engine starts draining the resumed run immediately rather than waiting for the maintenance tick (~2 minute stale threshold). Without this, the chat card's 5-minute polling budget would often expire before the workflow had even started resuming. Rejection skips this — there's no further engine work to do.

For approval-only workflows (a single `human_approval` step), the synthesised follow-up's "result" is the approval payload (`{ approved, notes, actor }`) rather than meaningful business data, since that's the workflow's only step output. Multi-step workflows where the last step is an external call or transformation surface that step's output instead. Output is capped at 8000 characters in the synthesised follow-up — workflows that emit larger payloads (full datasets, file blobs) get a `[truncated; N chars total]` stub the LLM can ask the user about.

**Empty-content assistant messages and the LLM context.** The synthetic message persists with `content: ''` so the chat UI can mount the `<ApprovalCard>` without rendering a redundant text bubble. Anthropic's Messages API rejects empty content blocks, so `buildMessages` (`lib/orchestration/chat/message-builder.ts`) filters out empty-content assistant rows when constructing the LLM history for the next turn. Without that filter, the user's follow-up message would fail with a 400 from the provider.

**Surfaces.** `<ChatInterface>` (the message-thread component used by setup-wizard, learn) renders the card inline with a synthesised follow-up via `sendFollowupWhenIdle`, which defers the send when another chat turn is mid-flight (otherwise `sendMessage`'s `if (streaming) return` guard would silently drop it). `<AgentTestChat>` (the single-turn component on the agent edit page Test tab and setup wizard's Test step) also mounts the card but resolves to a static notice — there's no message thread to carry the workflow output back into, so the admin sends a fresh message manually after approving. The embed widget mirrors `<ChatInterface>`'s queued-followup behaviour using its own `sending` flag.

**Carry-the-output-back, not resume-the-stream.** The chat handler is structured around one user message → one assistant reply (with tool-call iterations); re-entering it from a non-chat path would require a per-conversation pub/sub layer that doesn't exist. The polled-then-follow-up flow uses primitives that already exist and the `approval_required` event contract is forward-compatible if a future server-pushed implementation is added.

The [output guard](./output-guard.md) ships an opt-in `citationGuardMode` that flags two failure modes: under-citation (citations were retrieved but no marker appears in the response) and hallucinated markers (a marker referenced that no citation produced).

## Tool Loop Semantics

The tool loop is a bounded while-loop (`MAX_TOOL_ITERATIONS = 5`). Each iteration:

1. Calls `provider.chatStream(messages, options)` with `tools` populated from `getCapabilityDefinitions(agentId)`.
2. Drains the entire stream, capturing `assistantText`, all `tool_call` chunks, and the trailing `usage` from the `done` chunk.
3. Persists the assistant row (skipped when the turn was pure tool-use with no text).
4. **Output guard** — if no tool calls, scans the assistant text via `scanOutput()` before logging cost. If the guard blocks (mode = `block`), the cost is never logged and the stream terminates. See [Output Guard](./output-guard.md).
5. Fires `logCost` once per turn with `operation: CostOperation.CHAT`. Capability costs are logged separately by the dispatcher — there is no double counting.
6. If no tool call: yields `done` and returns.
7. If tool calls: increments the per-turn cost accumulator via `calculateCost(model, inputTokens, outputTokens)` BEFORE the fire-and-forget `logCost` write (so enforcement never depends on the DB write completing), then **per-turn cap check** (see below), then **re-checks monthly budget** via `checkBudget(agentId)` — prevents multi-tool conversations from exceeding budget mid-stream. Then dispatches via `capabilityDispatcher.dispatch` (wrapped in a 30-second timeout — see below), yields `capability_result`, persists `role: 'tool'` rows, invalidates the locked context if one is bound, and either returns (on `skipFollowup`) or loops.

Hitting the cap saves an error marker (see [Orphaned Message Prevention](#orphaned-message-prevention)), emits `{ type: 'error', code: 'tool_loop_cap' }` and logs a warn.

### Per-turn cost cap (improvement #39 — runaway-loop guard)

`agent.maxCostPerTurnUsd` (or, as fallback, `AiOrchestrationSettings.defaultMaxCostPerTurnUsd`) caps the total LLM cost of a single chat turn. Protects against a reflect / orchestrator / tool loop that keeps round-tripping the chat LLM — a single bad question becomes a few cents instead of a few dollars.

**Hard-stop semantics.** The check fires after every LLM iteration, AFTER the iteration's cost has been added to the per-turn running total, BEFORE the requested tools are dispatched. On breach:

1. Emit the dedicated `{ type: 'budget_exceeded_per_turn', code: 'budget_exceeded_per_turn', usedUsd, limitUsd, message }` SSE event. Discrete type so consumer UIs can render a specific "stopped early" affordance instead of guessing from a generic `error`.
2. Persist a partial assistant message with `metadata.endedReason = 'budget_exceeded'` + `metadata.budgetExceededDetail = { usedUsd, limitUsd }`. A reload thus renders the "stopped early" state correctly even after the SSE stream is gone.
3. Dispatch the `chat_budget_exceeded_per_turn` webhook fire-and-forget so partners can wire Slack / PagerDuty.
4. `return` from the generator. The requested tools for the cap-breaching iteration are **NOT** dispatched. Tools that completed before the cap was observed (e.g. in an earlier iteration) are preserved.

**Lazy resolution.** Settings is loaded only when the agent has no `maxCostPerTurnUsd` of its own; agents that opted in skip the settings lookup entirely. Failure to load settings (DB hiccup, partial migration) is treated as "no cap" with a warning log — chat doesn't fail because the OPS table is briefly unavailable.

**Scope limitation (v1).** Only the chat LLM's cost is summed against the per-turn cap. Tool capabilities that invoke their own LLMs (`search_knowledge_base` embeddings, `run_workflow`'s child execution) log their own `AiCostLog` rows but do not return `costUsd` from `CapabilityResult`, so they are not counted against the per-turn cap. The rolling summariser is counted: its calls run before the first LLM iteration and their cost seeds the turn total (see [Rolling Conversation Summary](#rolling-conversation-summary)). The runaway cases this guard targets (loops that keep round-tripping the chat LLM) are fully covered.

**Workflow `agent_call` parity.** The same per-turn cap (`agent.maxCostPerTurnUsd` → org `defaultMaxCostPerTurnUsd` → uncapped) is enforced inside `lib/orchestration/engine/executors/agent-call.ts`'s inner tool-iteration loop. So an agent with a per-turn cap is protected regardless of whether it's invoked through this streaming chat path or through a workflow `agent_call` step. The workflow variant aborts with `ExecutorError code: 'agent_call_budget_exceeded_per_turn'` (non-retriable) instead of emitting an SSE event — the step fails, carries its partial `tokensUsed`/`costUsd` onto the trace entry, and the workflow's error strategy (skip / continue / failure-branch) decides what happens next. See `.context/orchestration/engine.md` for the error-code table.

### Tool dispatch timeout

Every `capabilityDispatcher.dispatch()` call is wrapped in `withToolTimeout()` (default `TOOL_DISPATCH_TIMEOUT_MS = 30_000`). If a tool hangs beyond 30 seconds, the promise rejects with a timeout error, and the LLM receives a `{ success: false, error: 'Tool execution timed out' }` result.

### Tool error backoff

The handler tracks per-tool consecutive failure counts in a `Map<string, number>`. After a tool fails **2 consecutive times** (`TOOL_FAILURE_THRESHOLD`), subsequent requests for that tool are **skipped** — the LLM receives a `{ success: false, error: { code: 'tool_unavailable', message: '...' } }` result without dispatching. This prevents a broken tool from burning through all iterations. Success resets the counter.

### Multiple tool calls

Multiple tool calls in a single LLM turn are dispatched in parallel via `Promise.allSettled`. Each result is persisted individually. The backoff threshold applies per-tool — a failing tool in a multi-call turn doesn't block other tools.

## System message composition

The first `system` message is the merged agent prompt — composed in fixed order by `composeSections` in `lib/orchestration/agents/resolve-effective-prompt.ts`:

```
[Persona]
<persona text>

<systemInstructions>

[Guardrails]
<guardrails text>

[Brand Voice]
<brand voice text>
```

Persona / guardrails / brand voice are **inheritable** from the agent's optional `AiAgentProfile`. The streaming handler calls `resolveEffectivePrompt(agent, agent.profile)` before `buildMessages` so the text passed in already reflects the inheritance + override/append mode resolution. Sections with null text are omitted (no empty headers). The same resolver and helper are used by the workflow `agent_call` executor — chat and workflow produce byte-identical system prompts for a given agent.

See [`.context/orchestration/agent-profiles.md`](./agent-profiles.md) for the resolution rules and source-map contract.

## Context Builder

`buildContext(type, id, request?)` returns a `LOCKED CONTEXT` text block that gets spliced in as a second `system` message after the agent's stable instructions (KV-cache friendly — the instructions prefix is invariant across turns). The optional `request` is a generic `ContextRequest { userId? }` carrying per-request inputs — the streaming handler passes the turn's `userId` so a contributor can return **per-user** context, and the cache partitions by it. Omitting `request` (or an empty `userId`) is the shared-cache behaviour from before the widening.

```
=== LOCKED CONTEXT ===
type: pattern
id: 1

Pattern #1: ReAct

## overview
Reasoning plus acting is a reflex loop.

## details
...

=== END LOCKED CONTEXT ===
```

**Supported types:** only `pattern` is a built-in (delegates to `getPatternDetail`). Types with neither a built-in case nor a registered contributor (below) log a warn and return a benign "no loader" placeholder so the model doesn't hallucinate. Adding a built-in type is a ~10-line change — add a `case` in the switch.

**App-contributed context types (forks):** `registerContextContributor(type, loader)` teaches `buildContext` about additional types without editing the core switch. On a cache miss with no matching built-in case, the loader registered for that `type` is invoked; its returned body is framed and cached identically to a built-in. A built-in case always takes precedence over a same-type contributor. Put registrations in the auto-wired fork-owned scaffold **`lib/app/context-contributors.ts`** → `initAppContextContributors()`, which `buildContext` runs once before its first lookup (mirrors `lib/app/capabilities.ts` → `initAppCapabilities`). A throwing init never fails the turn — it is logged and rolled back to the pre-init registry, because a contributor left live by a partial init has its body framed into the system prompt of every turn using that type, where the model reads it as fact. See [Fork Init Seams](../architecture/fork-init-seams.md):

```typescript
// lib/app/context-contributors.ts — called once by buildContext() before the first lookup
import { registerContextContributor } from '@/lib/orchestration/chat';

export function initAppContextContributors(): void {
  // The loader receives the entity id and the per-request ContextRequest, so it
  // can key on `request.userId` to return per-user context.
  registerContextContributor('invoice', async (id, request) =>
    loadInvoiceSummary(id, request.userId)
  );
}
```

Registration is idempotent by type: re-registering a type replaces its loader. The loader signature is `(id, request: ContextRequest) => Promise<string>`; a loader that ignores the 2nd arg (`(id) => …`) stays valid. Ships empty upstream so a fork's edits merge cleanly.

**Cache:** plain `Map<string, { value, expiresAt }>` with a 60 s TTL per `(orgId, type, id, userId)`. An empty `userId` collapses to a single shared partition **within the org** (byte-for-byte the pre-widening key space), so one user's per-user context never leaks to another. The org comes first and is not optional (§108 t-712): `type` and `id` both arrive from the request and the bodies they key are built from tenant-owned rows — `pattern` keys by a pattern _number_ over `AiKnowledgeChunk` — so a user who belongs to two orgs would otherwise open `pattern:3` in one and be served its knowledge inside the other's prompt. At `single` the prefix is one constant. Matches the dispatcher's pattern — no shared TTL utility is introduced.

**Invalidation:** `invalidateContext(type, id, request?)` drops a single entry — pass the same `request` (i.e. `userId`) given to `buildContext` so the matching per-user partition is cleared, and call it inside the same org, since it builds the same org-prefixed key. The streaming handler calls this after every tool dispatch when a context is bound, so a future mutating capability (e.g. `update_pattern`) triggers a re-fetch on the next turn. Phase 2c ships no mutating capabilities, but the hook is wired so later slices don't need to retrofit.

## Resuming a surface conversation

A **surface** is a stable place a user returns to that is bound to an entity tuple — `AiConversation.(contextType, contextId)` (a pattern, a document, a fork's "module" or "role"). The chat handler already does two of the three things you'd expect with that tuple: it **binds** it onto a conversation at creation (`loadOrCreateConversation` stamps `contextType`/`contextId`) and **injects** entity context for it (`buildContext`). The third leg — **resuming** the surface's conversation — is `findResumableConversation`:

```typescript
import { findResumableConversation, streamChat } from '@/lib/orchestration/chat';

const conversationId =
  (await findResumableConversation({ userId, agentId, contextType, contextId })) ?? undefined;

// null → undefined → streamChat opens a fresh conversation, tagged with the tuple.
const events = streamChat({ message, agentSlug, userId, conversationId, contextType, contextId });
```

It returns the **id** of the user's most-recent-active conversation for that tuple (ordered by `updatedAt` desc), or `null` if none. The query is always scoped to `userId` + `agentId` + `isActive`, so a surface can never resume into another user's, another agent's, or an archived conversation — centralising that scoping is the point (a hand-rolled copy that forgets `userId` is a cross-user leak). **Deciding when to resume is the caller's job** — the handler never resumes by tuple on its own (a chat request with no `conversationId` still opens a fresh conversation), so this is opt-in per surface. Vanilla Sunrise ships no surface that calls it; it's the primitive a fork (or a future core UI) uses instead of re-deriving the query. The existing `@@index([contextType, contextId])` on `AiConversation` supports the lookup — no migration.

## Guard-floor seam

The three inline guards — input (prompt-injection scan), [output](./output-guard.md) (topic/brand), [citation](./output-guard.md#citation-guard) — resolve their mode from the agent config (falling back to the global setting). `registerGuardFloorContributor(key, contributor)` lets a fork enforce a per-turn **minimum** mode for any of them without editing the guard sites — e.g. a governance policy that says "this surface must at least warn on output".

**A floor only ever RAISES a guard, never lowers it.** Strictness is ordered `none` < `log_only` < `warn_and_continue` < `block`, and the effective mode is `max(resolved agent/global mode, strictest registered floor)`. An empty registry leaves guard-mode resolution byte-for-byte unchanged (inert in vanilla Sunrise).

A contributor is keyed on the turn's `(contextType, contextId, agentId)` and returns a `GuardFloors` = `Partial<Record<'input'|'output'|'citation', GuardMode>>` (it may be async). The handler collects floors **once** per turn (`collectGuardFloors`) and applies each via `applyGuardFloor(guard, resolvedMode, floors)` at the three guard sites. Multiple contributors merge to the strictest per guard; a contributor that throws is logged and ignored (never fails the turn); a returned value that isn't a known `GuardMode` is dropped. A throwing **init** is logged and rolled back to the pre-init registry — a floor can only raise, so a partial apply cannot weaken a guard, but it would make _which_ guards are raised depend on where the bug sits in your init rather than on your policy. See [Fork Init Seams](../architecture/fork-init-seams.md).

```typescript
// lib/app/guard-floor-contributors.ts — called once by the chat handler
import { registerGuardFloorContributor } from '@/lib/orchestration/chat';

export function initAppGuardFloorContributors(): void {
  registerGuardFloorContributor('facilitation-policy', async ({ contextType, agentId }) =>
    contextType === 'facilitation' ? { output: 'warn_and_continue' } : {}
  );
}
```

Pairs with the [Guard-events seam](#guard-events-seam) below: a floor is a **pre-detection** input to how strictly a guard acts; an event is a **post-detection** observation that a guard fired.

## Tool-narrowing seam

Every person who chats with an agent is offered the tools the agent is bound to (`getCapabilityDefinitions(agent.id)`). `registerToolNarrower(key, narrower)` lets a fork take some of them away for some people on some turns, without building one agent per role — e.g. offer `issue_refund` only to people with a support role, or only on the billing page.

A narrower receives a `ToolNarrowingRequest` — `agentId`, `agentSlug`, `userId` (plus `embedVisitorId` for an anonymous embed visitor, whose `userId` is then not a `User.id`), `conversationId`, `contextType`, `contextId`, `scope` (the consumer's `ChatRequest.scope`, a hint from the request body: fine to narrow on, never to widen on) and `offered`, the bound tool names — and returns the names to keep (it may be async). The org is the ambient tenant context.

- **Narrow-only.** A returned name the agent does not bind is dropped, so a narrower cannot grant a tool. With several narrowers the turn is offered what all of them kept.
- **The same list is offered and accepted.** The handler applies the narrowed list to the tool definitions sent to the model _and_ to `advertisedToolNames`, so a narrowed-out name the model emits anyway is refused as `tool_not_advertised`. Each capability's own access check still runs at dispatch.
- **Fails closed.** A narrower that throws, rejects, takes longer than `TOOL_NARROWER_TIMEOUT_MS` (5 s; it runs before the first token) or returns anything but an array of strings leaves that turn with **no tools**, logged as an error. A throwing **init** is rolled back like every fork seam, but rolling back here would offer every tool to everyone, so the failure is remembered and every turn gets no tools until it is fixed. The chat still answers; it cannot call a tool. See [Fork Init Seams](../architecture/fork-init-seams.md).
- **Tools only.** An agent's `responseFormat` is still decided on its bound tools, so a turn a narrower leaves with no tools does not switch to structured output.
- An empty registry leaves the offered list unchanged (inert in vanilla Sunrise). The narrower runs once per turn, chained onto the capability read in the pre-token batch.

```typescript
// lib/app/tool-narrowers.ts — called once by the chat handler
import { registerToolNarrower } from '@/lib/orchestration/chat';
import { userHasRole } from '@/lib/app/roles'; // your own lookup

export function initAppToolNarrowers(): void {
  registerToolNarrower('support-only-refunds', async ({ userId, embedVisitorId, offered }) => {
    if (embedVisitorId || !(await userHasRole(userId, 'support'))) {
      return offered.filter((name) => name !== 'issue_refund');
    }
    return offered;
  });
}
```

### Workflows started from chat

A workflow the chat starts with `run_workflow` is narrowed for the same person (t-1266). The turn hands `run_workflow` the person it was for, and the run saves it on `AiWorkflowExecution.toolNarrowing`, so it still applies after an approval pause and a resume. Then:

- **Each `agent_call` step** (and each `orchestrator` delegation, which runs through it) asks the narrowers about its own agent's bound tools for that person. The request carries the chat turn's `userId`, `embedVisitorId`, `conversationId`, `contextType`, `contextId` and `scope`, the step's `agentId` / `agentSlug`, and `workflow: { slug, executionId, stepId }`, which is absent on a chat turn. Check `workflow` if your rule should differ inside a workflow. The narrowed list is both what the model is offered and what dispatch accepts, and a narrower that fails gives that step no tools, as on a chat turn.
- **Each `tool_call` step** (a fixed tool the workflow's author chose) asks the narrowers about its one tool, as the agent whose `run_workflow` call started the run. If they drop it, the step fails with `tool_narrowed` and the tool does not run.
- **A workflow started inside one** with `run_workflow` (from an `agent_call` or `tool_call` step) carries the same person on.
- **A saved value that can't be read back** gives every step of the run no tools, logged as an error.

A workflow started any other way is not narrowed: a schedule, a webhook or inbound trigger, an admin run, or an admin rerun of a run that chat started. The person who starts it is an operator, not the person in the chat. Other paths to a capability (MCP, an API key) are not narrowed either, so a rule that must hold everywhere belongs in the capability's own access check too.

## Guard-events seam

The post-detection sibling of the guard-floor seam. When an inline guard **flags**, the handler calls `emitGuardEvent(...)` so a fork can OBSERVE the firing and react — notify, log, escalate — without editing the guard sites or changing detection. `registerGuardEventContributor(key, contributor)` registers the observer.

**Fire-and-forget.** Emission never delays or breaks the turn: each contributor runs on a microtask (so it can't block the handler), and a synchronous throw or an async rejection is swallowed and logged. It fires **before** the `block` short-circuit, so a `block` outcome is still observed. An empty registry is a no-op — inert in vanilla Sunrise.

A contributor receives a `GuardEventContext` keyed on the turn's `(contextType, contextId, agentId, userId, conversationId)` — plus `embedVisitorId` when the caller is an anonymous embed widget visitor, whose `userId` is then the synthetic visitor id rather than a `User.id`, so check it before writing `userId` into a foreign key to `user` (#705, t-765) — and a `GuardEvent` = `{ guard: 'input'|'output'|'citation', outcome: GuardMode }` — where `outcome` is the effective mode the guard acted in (`block` = turn stopped, `warn_and_continue` = warned, `log_only` = logged only, `none` = flagged but no action). It is **observation only**: it cannot change detection or the action taken (use a guard-floor contributor to raise strictness). A throwing init is logged and rolled back: contributors registered before the throw would otherwise observe every guard firing for the life of the process — and these are the observers that notify and escalate — from a config the log reports as disabled. See [Fork Init Seams](../architecture/fork-init-seams.md).

```typescript
// lib/app/guard-event-contributors.ts — called once by the chat handler
import { registerGuardEventContributor } from '@/lib/orchestration/chat';

export function initAppGuardEventContributors(): void {
  registerGuardEventContributor('escalation', (ctx, event) => {
    if (event.outcome === 'block') void notifyModerators(ctx, event); // fire-and-forget
  });
}
```

## Rolling Conversation Summary

When the rows after the stored summary exceed the effective message-count cap (`AiAgent.maxHistoryMessages ?? MAX_HISTORY_MESSAGES`, default 50), the streaming handler represents the messages that fall out with a concise LLM summary instead of silently truncating them. This preserves the original problem, key decisions, and important context across long conversations.

**History is read from the summary's pin onward.** The history read does not take "the newest N rows and hope the summary's pin is among them". With a stored summary it reads the rows strictly after `summaryUpToMessageId` (oldest first, at most `HISTORY_LOAD_LIMIT` = 200 per read); without one, or when the pin's row no longer exists, it reads the newest 200. So the summary always sees every row after the point it covers, however many a turn wrote (one parallel tool dispatch saves a row per call), and no headroom or clamp is needed to protect the pin. Two kinds of row are dropped from what is read, by one check (`isLeftOutOfHistory`, `lib/orchestration/chat/message-builder.ts`) made in code because both flags live in the JSON `metadata` column: error markers (`metadata.error`), and the rows of a turn the LLM privacy layer refused under `block` (`metadata.excludedFromHistory`, set by the handler on every row that turn persisted, and on every row of an earlier exchange the refusal found the details in; see [LLM privacy layer → t-1014](../privacy/llm-privacy-layer.md#what-is-built-t-1014) and [t-1017](../privacy/llm-privacy-layer.md#what-is-built-t-1017)). A stored summary such a refusal found them in is replaced by its gap note alone, and its pin kept, so the rows it covered are not read again. Both are dropped before the summariser sees the rows, so a summary never carries either forward; both stay in the transcript. Verbatim memory is therefore at most `HISTORY_LOAD_LIMIT` however high `maxHistoryMessages` is (the field allows 500); the summary describes everything before (#655).

**More than `HISTORY_LOAD_LIMIT` rows after the pin** (a long summariser outage, or a run of tool-heavy turns): the handler folds forward in **catch-up passes**, inline, before the reply streams. Each pass summarises the oldest rows of what was read — at most `SUMMARY_CATCHUP_MESSAGES` (100) and at most `SUMMARY_CHUNK_MAX_CHARS` (250,000) characters once each row is clipped to `SUMMARY_ROW_MAX_CHARS` (2,000), so one huge tool-result row cannot make a call that always fails (the ordinary summarisation obeys the same budget, and when every row is long it stops short and the next turn continues from the pin it persisted) — with the stored text's body as `previousSummary`, persists the new pin, and reads again. The summary always covers a contiguous prefix; nothing is skipped. A run of nothing but error markers just moves the pin past them.

**Summariser work in a turn is bounded** because each call is one the user waits behind and pays for: at most `SUMMARY_MAX_CALLS_PER_TURN` (3) in total — catch-up passes and the ordinary summarisation together; every call's cost is added to the turn's cost (`turnCostUsd`), so the per-turn cap applies, and no call starts once the summariser's own spend has reached it; the request's abort signal is handed to the provider, and no call starts, and no pin is written, once the client has gone. Progress is persisted per call, so the next turn resumes where this one stopped. When a pass cannot run (the summariser falls back), the call budget is spent, the client left, or a concurrent turn moved the pin, the stored summary is kept exactly as it is, the newest 200 rows are shown, and the rows between the pin and them are announced as `[... up to N earlier messages omitted ...]` (the builder's `omittedBeforeHistory`; "up to" because the count includes error markers, which are never shown). Explicit, not silent.

**Writes are compare-and-set.** The summary and its pin are written together with `updateMany`, filtered on the pin the turn read, so two concurrent turns cannot pair one's text with the other's pin. The one that loses the race discards its fold (it still uses it for its own prompt) and stops folding.

**No pin yet, more than 200 rows** (a conversation that predates summarising), or the pin's row was deleted: the newest 200 are read and the rows older than them are `omitted`. A summary is then built even if nothing would otherwise leave the prompt (it is forced to cover at least the oldest row read, so it works at any cap, including 200 and above), pinned inside what was read. The gap is written **by the code**, not the model, as a first line of the saved text — `(up to N earlier messages may not be described in this summary.)` — and is stripped before the text goes to the summariser and put back after, so a summary the model paraphrases cannot paraphrase the gap away. A deleted pin keeps the old summary and adds the same note. If the summary cannot be built, the gap is announced as omitted and the next turn tries again.

Agents that set `maxHistoryMessages` to a smaller value see summarisation kick in earlier; agents that set it to `0` get a pure-summary view of all prior turns (no verbatim history on any turn).

### The model: a prefix, not a window

**The summary covers a _prefix_ of the conversation.** `AiConversation.summaryUpToMessageId` names the newest message inside it, and `AiConversation.summary` holds the text. Reuse asks one question:

> Does the stored prefix already contain everything this turn has to drop?

Note what it does **not** ask: whether the boundary matches. The drop boundary is the edge of a sliding window and advances by about two messages a turn (one user, one assistant), so an equality check can essentially never hold — which is exactly what #654 was. Every turn past the window paid for a fresh summarisation of the whole dropped region, on the agent's own provider, and [the cost row was discarded](#cost-attribution) so nothing on the Costs page moved.

Because the boundary moves every turn, staying reusable means summarising **past** the requirement. `SUMMARY_LOOKAHEAD_MESSAGES` (10, in `chat/types.ts`) is how far. One summarisation then serves roughly five turns **at the default cap** — see the clamp below for what happens to a very small window.

**The summary boundary is also the drop boundary.** The handler passes `historyDropCount` to `buildMessages`, which takes the larger of that and its own cap-derived figure. Two independently-computed boundaries that have to agree is the shape that produced the bug; there is now one number, and the lookahead messages are inside the summary rather than appearing in the prompt both ways. The practical effect is that verbatim history sits between `cap - min(SUMMARY_LOOKAHEAD_MESSAGES, floor(cap / 2))` and `cap` messages rather than exactly at `cap`. **The lookahead never takes more than half the window**, and that clamp is load-bearing rather than defensive: `maxHistoryMessages` is validated `min(0).max(500)`, so a cap below the lookahead is a supported configuration, and a fixed 10 would summarise an agent with `maxHistoryMessages: 4` down to zero verbatim history — losing the assistant turn the user is replying to — on roughly every third turn. At the default cap of 50 the clamp is `min(10, 25)` = 10 and nothing changes. At `0`, the documented stateless setting, it is `0`, which is the pure-summary view that setting asks for.

**At caps of 1–3 the reuse win does not apply.** A clamped lookahead of 0 or 1 is exhausted by the next turn's two new messages, so those agents summarise on every turn — for them the #654 cadence is unchanged. That is inherent rather than an oversight: a two-message window has no room to both summarise ahead and keep anything verbatim, and keeping the last exchange is worth more than saving the call. What did change for them is the price of each call — it folds the ~2 new messages into the stored summary instead of re-deriving the whole prefix. Read "one call serves ~5 turns" as a statement about the default cap, not about every configuration.

### How it works

1. After loading history (and any catch-up passes), the handler computes `requiredDrop = rows.length - effectiveCap`, where `rows` are the loaded rows after the pin. If it is zero, nothing is summarised — but a stored summary is still rendered (it describes the rows before the first one loaded), labelled `[Conversation summary of earlier messages]` without a count.
2. Otherwise it **extends**: yields `{ type: 'status', message: 'Summarizing conversation history...' }` and calls `summarizeMessages()` with the stored text as `previousSummary` and the oldest `requiredDrop + lookahead` loaded rows. The model folds them in. There is no separate "reuse" check: after an extension the pin sits `lookahead` rows past what was needed, so the next turns' rows after the pin stay within the cap and nothing runs.
3. If the summariser falls back, is not allowed (call budget, cost, abort), or loses the compare-and-set, the stored summary is kept, nothing is persisted for that call, and the rows past the cap are announced as omitted.
4. The result is persisted with the new pin, and passed to `buildMessages()`, which emits it as a `[Conversation summary of N earlier messages]` system message instead of the `[... N older messages omitted ...]` marker.

**Extension keeps the cost proportional to what was added**, not to the length of the conversation — and it is what lets the summary outlive the rows: the stored text is folded forward, never re-derived or discarded.

**Budget:** the `routing` task-type model (budget tier, e.g. Haiku) via `getDefaultModelPinForTaskOrNull('routing')` (on the conversation's provider; one naming another gives way to the conversation's model, §136 t-1068; with none saved, the chat default on that provider, else the conversation's model, t-1283), capped at `maxTokens: 500`.

<a id="cost-attribution"></a>**Cost attribution:** logged as a `CHAT` operation against the **real** `agent.id` and `conversation.id`, with `metadata.kind = 'conversation_summary'` so analytics can separate summarisation from turns a user asked for. `operation` stays `CHAT` because it is a chat completion billed to that agent. Until #654 this row carried the literals `'system'` and `'summary'` — both columns are foreign keys, so every insert was rejected with P2003, swallowed by `logCost`, and the spend appeared only on the provider invoice.

**Failure:** `summarizeMessages` never throws; it returns `fellBack: true` — and it does so for an **empty completion** as well as an error, because a content filter or a reasoning model exhausting its 500-token budget is a failure too. `fellBack` is derived from the raw completion rather than by comparing the result to the placeholder: with the previous summary returned on failure, that comparison would report success and the caller would advance the pin over messages nothing describes. The handler **does not persist a `fellBack` result** — writing it would replace a good summary with a placeholder and record it as covering messages nothing describes, permanently, from one transient provider error. It drops only what the cap demands, uses what is stored, and tries again next turn.

**Two things about stored summaries that are not obvious.** A row whose `summary` is the placeholder text is treated as _no summary at all_ (`isPlaceholderSummary`): the pre-#654 code persisted `fellBack` results unconditionally, so live conversations exist in that state, and folding one forward under the extend prompt — which requires earlier content to be carried forward — would propagate the apology indefinitely. And a stored summary covers _none of the loaded rows_ (they all come after its pin) while still being real context; it is rendered as `[Conversation summary of earlier messages]`, without a count, rather than being dropped or given an invented one.

## User Memory

Per-user-per-agent persistent memory that survives across conversations. Stored in the `AiUserMemory` model as key-value pairs scoped to `(userId, agentId)`.

**How it works:**

1. Before building the message array, the handler loads all memories for `(request.userId, agent.id)` from `AiUserMemory`, ordered by `updatedAt DESC`, capped at 50 entries.
2. If memories exist, they're injected after the context block but before conversation history: a `[User memories]` heading, then one system message per memory, formatted `- key: value`. Joined, they read as one block; they are separate so a refusal under the privacy layer's `block` mode can say which memory held personal details.
3. Agents read/write memories via two built-in capabilities: `read_user_memory` and `write_user_memory`.
4. Under the privacy layer's `block` mode, a turn refused because a memory held personal details **deletes that memory** and ends as `privacy_blocked_memory`, so the user's next turn goes on. See [LLM privacy layer → t-1018](../privacy/llm-privacy-layer.md#what-is-built-t-1018).

**An embed widget visitor has no memory** (#705, t-765). Both capabilities refuse a visitor with `anonymous_visitor`, and the load in step 1 finds no rows under a visitor id. The visitor id is a hash of the embed token and the client IP, so remembering per visitor would read one person's memories back to everyone sharing their address. See [`embed.md`](./embed.md#a-visitor-is-not-a-user).

**Capabilities:**

| Capability          | Parameters                     | Behavior                                                           |
| ------------------- | ------------------------------ | ------------------------------------------------------------------ |
| `read_user_memory`  | `key?: string`                 | Returns all memories (or single by key) for the current user+agent |
| `write_user_memory` | `key: string`, `value: string` | Upserts a memory — creates if new, updates if existing             |

**Schema:** `AiUserMemory` has a compound unique `(userId, agentId, key)`. Keys are limited to 255 chars, values to 5000 chars.

## Input Guard Modes

The input guard (`scanForInjection`) behavior is now configurable via `OrchestrationSettings.inputGuardMode`:

| Mode                 | Behavior on flagged input                                                  |
| -------------------- | -------------------------------------------------------------------------- |
| `log_only` (default) | Logs the detection, continues processing                                   |
| `warn_and_continue`  | Logs + yields `{ type: 'warning', code: 'input_flagged' }` event to client |
| `block`              | Yields `{ type: 'error', code: 'input_blocked' }` and stops processing     |

In all modes, unflagged input proceeds normally. The mode is read from the cached settings singleton (30s TTL), so changes via PATCH `/settings` take effect within 30 seconds.

## Error Codes

Every terminal `error` event carries one of these stable `code` values:

| Code                     | Source                                                            | Meaning                                                                                                                                                                              |
| ------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agent_not_found`        | `loadAgent` — no active `AiAgent` with that slug                  | Resolve the slug or activate the agent                                                                                                                                               |
| `conversation_not_found` | Supplied `conversationId` doesn't match userId/agentId/isActive   | Caller sent a stale or cross-user conversation id                                                                                                                                    |
| `budget_exceeded`        | `checkBudget` returns `withinBudget: false` (initial or mid-loop) | Agent has spent more than `monthlyBudgetUsd` this calendar month                                                                                                                     |
| `org_budget_exceeded`    | Same, with `orgCapExceeded: true`                                 | The agent's org has spent its `Org.settings.quotas.monthlyBudgetUsd` this calendar month                                                                                             |
| `global_budget_exceeded` | Same, with `globalCapExceeded: true` (checked first)              | Every org together has spent the install's `globalMonthlyBudgetUsd` this calendar month                                                                                              |
| `output_blocked`         | Output guard in `block` mode flagged the response                 | Admin has configured strict output filtering — response rejected by content policy                                                                                                   |
| `tool_loop_cap`          | Tool loop exhausted `MAX_TOOL_ITERATIONS`                         | A confused model or broken capability is spinning                                                                                                                                    |
| `input_blocked`          | Input guard in `block` mode flagged the message                   | Admin has configured strict input filtering — message rejected by security policy                                                                                                    |
| `internal_error`         | Any other thrown exception                                        | Provider failure, DB outage, etc. `message` is a **generic** sanitized string — the raw error is logged server-side only. A crash also carries `reference`, the code on its log line |

**A reached budget does not stop a local model.** When the agent's primary provider is local, the three budget codes are held rather than emitted: the turn answers on the local provider. `run()` wraps the turn in `withPaidCallHold`, and the handler sets the hold, so the provider manager's spend gate refuses every paid call the turn would make (a fallback, a failover mid-stream, the summarizer, embeddings, a tool) with the held code. Failover passes over a refused paid candidate without a `provider_retry` warning. If nothing local is left, the turn ends on the code with a `content_reset`, an error marker and the `budget_exceeded` webhook, as a refusal before the turn would. In the other direction, a paid primary the org or global cap refuses part way through fails over to a local fallback, and no circuit breaker hears of it. The org and global caps are enforced by the same gate on every paid call, chat or not; see [LLM providers → The spend gate](./llm-providers.md#the-spend-gate).

The three budget messages are the error registry's words for the code (`getUserFacingError`), the same whether the turn was refused before it started or by the gate part way through. None names an amount.

Dispatcher-level failures (`unknown_capability`, `rate_limited`, `requires_approval`, `invalid_args`, `execution_error`) surface as `capability_result` events with `success: false` — they're not fatal to the chat turn. The LLM sees them as tool errors unless `skipFollowup` is set.

## OTEL tracing

The chat turn is wrapped in a top-level `chat.turn` span; each pass through the streaming retry loop opens an `llm.call` child span. Mid-stream provider failover is recorded as an exception + `sunrise.provider.failover_from` / `sunrise.provider.failover_to` attributes on the failed span; the retry attempt opens a fresh `llm.call` sibling. Capability dispatches automatically attach as children of the active `llm.call` via the dispatcher's internal wrap.

Span status follows OTEL conventions: `error` for caught exceptions (provider error, internal error, `ChatError`); `ok` for in-try error events (budget exceeded, output guard block, conversation cap) — application-level outcomes equivalent to HTTP 4xx, not transport failures.

See [`tracing.md`](tracing.md) for the full guide.

## Supporting modules

Three internal modules under `lib/orchestration/chat/` are not exported from the barrel but are core to the handler. Documented here so they aren't invisible to future readers.

### `summarizer.ts` — rolling history summary

- Primary export: `summarizeMessages(messages, providerSlug, fallbackSlugs, options?)` returning a `SummarizeResult`.
- `options.previousSummary` switches it from _summarise_ to **extend**: the prior text and the delta go to the model together, under a prompt that requires the earlier content to be carried forward rather than replaced. `options.agentId` / `options.conversationId` attribute the cost row.
- Called by the handler from the [Rolling Conversation Summary](#rolling-conversation-summary) flow once the rows after the stored summary's pin exceed the cap (`agent.maxHistoryMessages ?? MAX_HISTORY_MESSAGES`), and by the catch-up passes when more than `HISTORY_LOAD_LIMIT` rows follow the pin.
- Runs on the **`routing` task-type model** (budget tier, e.g. Haiku) resolved via `getDefaultModelPinForTaskOrNull('routing')` in the LLM settings resolver, and always on the conversation's provider and fallbacks: when that default names another provider (`provider::model`, §136 t-1068), the summary is made with the conversation's own model instead, so a conversation's history never goes somewhere its agent does not send it. With no routing default saved, the chat default is used when it names this provider, else the conversation's own model (t-1283). Capped at `maxTokens: 500`.
- Logs cost as a `CostOperation.CHAT` row against the caller's real agent and conversation, tagged `metadata.kind = 'conversation_summary'`. Both columns are foreign keys — pass a real row id or pass nothing; a placeholder is rejected and swallowed (#654).
- **Never throws.** Any failure (provider down, LLM error, empty response) returns `fellBack: true` with `previousSummary` if there is one, and `FALLBACK_MESSAGE = '[Summary unavailable — earlier messages omitted]'` otherwise, so the chat turn keeps moving and a good summary is never destroyed by a bad call.
- Prompt is a fixed system message telling the model to produce a third-person summary covering the original problem, key decisions, facts/constraints, and current state.

### `token-estimator.ts` — context window sizing

- `estimateTokens(text, modelId?)` — when `modelId` is supplied (production path), delegates to `tokeniserForModel(modelId)` from `lib/orchestration/llm/tokeniser.ts` — exact for OpenAI, calibrated approximators for Anthropic / Gemini / Llama. Without `modelId`, falls back to a `chars / 3.5 + 4` heuristic.
- `estimateMessagesTokens(messages, modelId?)` — sum of `estimateTokens` across every message's extracted text content.
- `truncateToTokenBudget(history, maxTokens, modelId?)` — drops messages from the **front** of the array (oldest first) until the remainder fits. Always keeps at least one entry. Returns `{ messages, droppedCount }`.
- Estimates are deliberately **conservative** — better to truncate early than blow past the provider's context window. Per-provider routing and calibration multipliers are documented in [`llm-providers.md` → Tokenisation](./llm-providers.md#tokenisation).

### `message-embedder.ts` — async embedding for semantic search

- `queueMessageEmbedding(messageId, content)` — fire-and-forget. Called after writing an assistant `AiMessage` row; returns immediately and runs the actual embed on a detached promise. Failures are logged but never surfaced to the chat stream. Messages shorter than 20 chars are skipped.
- `backfillMissingEmbeddings(batchSize = 25)` — called from the unified maintenance tick (see [`scheduling.md`](./scheduling.md#unified-maintenance-tick-admin-auth-or-cron-secret-preferred)). Finds assistant messages without a matching `AiMessageEmbedding` row (via `LEFT JOIN`) and re-embeds up to `batchSize` entries per invocation: replies whose embedding never failed first, newest first, then those whose retry time (`AiMessage.embeddingRetryAt`) has come. Any failed or refused attempt, on either path, sets that time: 15 minutes after the first failure (one backfill interval), doubling each time, at most a week. See [LLM privacy layer → Embeddings](../privacy/llm-privacy-layer.md) (t-1016).
- Internally `generateAndStoreEmbedding` truncates content above 8000 chars (cost control) and upserts through a raw `INSERT ... ON CONFLICT` so double-invocations are idempotent.
- Powers `POST /conversations/search` (pgvector semantic search) — without the embedder those endpoints return empty results. See [`orchestration-conversations.md`](../admin/orchestration-conversations.md).

## HTTP Surface

Session 3.3 shipped the admin SSE route at `app/api/v1/admin/orchestration/chat/stream/route.ts`. It's a thin wrapper — roughly:

```typescript
import { sseResponse } from '@/lib/api/sse';
import { streamChat } from '@/lib/orchestration/chat';

export const POST = withAdminAuth(async (request, session) => {
  const body = await validateRequestBody(request, chatStreamRequestSchema);
  const events = streamChat({ ...body, userId: session.user.id, signal: request.signal });
  return sseResponse(events, { signal: request.signal });
});
```

Full request/response contract, curl examples, and a browser JS client example live in [`admin-api.md`](./admin-api.md#chat-streaming). The SSE bridge itself is documented in [`../api/sse.md`](../api/sse.md).

### Error sanitization — hard guarantee

The catch-all `internal_error` event **no longer forwards `err.message`**. Before Session 3.3 this was a live information leak: Prisma connection strings, provider SDK errors, and internal hostnames flowed straight to the client. The fix in `lib/orchestration/chat/streaming-handler.ts`:

```typescript
// Do NOT forward raw err.message — it can leak Prisma internals,
// provider SDK details, and internal hostnames to the client. The
// detailed error has already been logged above, under the reference.
yield errorEvent('internal_error', 'An unexpected error occurred', reference);
```

Detailed errors are logged server-side by `recordFailure()` immediately before the yield (`streaming-handler.ts` — search for the catch-all around the end of `run()`). The event's `reference` is on that log line, so a client that shows it gives support something to search for ([Error References](../errors/error-references.md)). Sunrise's own chat screens do not show it yet.

The SSE bridge in `lib/api/sse.ts` has a second sanitization layer for the pathological case where the iterator itself throws (rather than yielding a domain `error` event): it emits a generic `{ code: 'stream_error', message: 'Stream terminated unexpectedly', reference }` frame and closes. Belt and braces — neither layer ever leaks raw error text.

Typed domain errors (`ChatError` — `agent_not_found`, `conversation_not_found`, `budget_exceeded`, `tool_loop_cap`) still pass through with their original stable codes and messages because they're yielded as events, not thrown.

## Anti-Patterns

**Don't** wrap the handler in SSE framing inside `lib/orchestration/chat/`. That's the route layer's job:

```typescript
// Bad — couples the handler to Next.js
import { NextResponse } from 'next/server';
export async function* badHandler() {
  yield new NextResponse('data: ...\n\n');
}
```

**Don't** call `providerManager.getProvider` or `capabilityDispatcher.dispatch` from agent-facing code paths. Use `streamChat` — it wires budgets, cost logging, and message persistence correctly.

**Don't** skip `registerBuiltInCapabilities()`. `streamChat` calls it at the top of every turn (idempotent), so new test harnesses and CLI callers get the right handler map without thinking about it.

**Don't** emit your own `CostOperation.CHAT` log rows from capability code. The chat handler owns per-turn chat costs; capabilities log their own `tool_call` rows via the dispatcher.

**Don't** import `next/*` anywhere under `lib/orchestration/chat/`:

```typescript
// Will break the platform-agnostic contract
import { NextRequest } from 'next/server';
import { cookies } from 'next/headers';
```

**Don't** persist custom message shapes — stick with the four `AiMessage.role` values (`user`, `assistant`, `system`, `tool`). `buildMessages` normalises unknown roles to `user` with a warn so a corrupt row can't crash the provider, but that's a safety net, not a design pattern.

## Testing

Unit tests live in `tests/unit/lib/orchestration/chat/`. Mocking style matches the rest of the orchestration domain:

```typescript
vi.mock('@/lib/db/client', () => ({
  prisma: {
    aiAgent: { findFirst: vi.fn() },
    aiConversation: { findFirst: vi.fn(), create: vi.fn() },
    aiMessage: { findMany: vi.fn(), create: vi.fn() },
  },
}));
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@/lib/orchestration/llm/provider-manager', () => ({ getProvider: vi.fn() }));
vi.mock('@/lib/orchestration/llm/cost-tracker', () => ({
  checkBudget: vi.fn(),
  calculateCost: vi.fn(() => ({ totalCostUsd: 0.03 /* ... */ })),
  logCost: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/orchestration/capabilities/dispatcher', () => ({
  capabilityDispatcher: { dispatch: vi.fn() },
}));
vi.mock('@/lib/orchestration/capabilities/registry', () => ({
  registerBuiltInCapabilities: vi.fn(),
  getCapabilityDefinitions: vi.fn().mockResolvedValue([]),
}));

const { streamChat } = await import('@/lib/orchestration/chat/streaming-handler');
```

Notes:

- Build a mock `LlmProvider` whose `chatStream` yields a different scripted `StreamChunk[]` per turn (see `tests/unit/lib/orchestration/chat/streaming-handler.test.ts`). This lets a single test script a full tool round-trip.
- For assertions on the fire-and-forget `logCost`, flush microtasks (`await Promise.resolve(); await Promise.resolve();`) before inspecting the mock.
- Drain each stream with a tiny `collect()` helper rather than manual `for await` — it makes assertions on the full event sequence much cleaner.
- Don't mock `@/lib/orchestration/chat/message-builder` — it's pure and fast.

Run the suite:

```bash
npx vitest run tests/unit/lib/orchestration/chat
```

## Smoke Testing

`scripts/smoke/chat.ts` exercises `streamChat` end-to-end against the real dev Postgres database, with a fake `LlmProvider` injected via `registerProviderInstance` (no API key, no SDK, no network). It verifies the full event sequence, the persisted `AiMessage` rows, and the fire-and-forget `AiCostLog` row actually land.

```bash
npm run smoke:chat
```

Run this whenever you touch `streaming-handler.ts`, `provider-manager.ts`, or the `AiConversation`/`AiMessage`/`AiCostLog` schema — unit tests mock Prisma, so a broken FK chain or import binding can slip through vitest but not the smoke script. See [`scripts/smoke/README.md`](../../scripts/smoke/README.md) for safety rules and the template to follow when adding more smoke scripts.

## Context Window Management

The message builder supports token-aware truncation to prevent exceeding model context limits. Configured via `contextWindowTokens` and `reserveTokens` on `BuildMessagesArgs`.

**How it works:**

1. System prompt, user message, and history are assembled
2. If `contextWindowTokens` is set, the builder calculates a token budget: `contextWindowTokens - reserveTokens - systemTokens - userTokens - attachmentTokens` (where `attachmentTokens = attachments.length × ATTACHMENT_OVERHEAD_TOKENS`)
3. `truncateToTokenBudget()` drops the oldest history messages until the remaining messages fit the budget
4. At least one history message is always kept

Token estimation is **per-provider tokeniser-aware** — the streaming handler passes the agent's `model` into `buildMessages()`, which routes to `tokeniserForModel(modelId)`. OpenAI models get exact counts via `gpt-tokenizer` (`o200k_base` / `cl100k_base`); Anthropic, Gemini, and Llama-family get calibrated approximators that overestimate by 5–10% for safety. See [`llm-providers.md` → Tokenisation](./llm-providers.md#tokenisation).

When `contextWindowTokens` is not set, the handler falls back to the message-count cap (`agent.maxHistoryMessages ?? MAX_HISTORY_MESSAGES`, default 50).

**Key files:** `lib/orchestration/chat/token-estimator.ts`, `lib/orchestration/chat/message-builder.ts`

## Mid-Stream Retry & Recovery

If the LLM stream fails mid-response (network error, provider outage), the handler automatically retries with the next fallback provider:

1. Whatever the failed call was billed for is recorded, if the error carries usage (`ProviderError.usage`) — before any decision about what to do next, so every exit below is covered
2. If the error is a **client abort** (`isClientAbort()` — stop pressed, tab closed, navigation), it throws immediately: no retry, and **no circuit breaker failure**. A reader hanging up is not evidence about provider health, and at `failureThreshold: 5` five cancellations would open the circuit for every agent on that slug
3. Otherwise the handler records a circuit breaker failure for the current provider, shifts the next slug from `remainingFallbacks` and emits a `{ type: 'warning', code: 'provider_retry' }` SSE event
4. A `{ type: 'content_reset', reason: 'provider_fallback' }` event is yielded — **clients must discard any buffered `content` deltas** received before this event
5. Accumulated content and tool calls are reset, and the stream restarts from the new provider
6. After `MAX_STREAM_RETRIES` (2) attempts or no more fallbacks, the error propagates

This differs from the initial provider fallback (`getProviderWithFallbacks`) which only selects the starting provider based on circuit breaker state. Mid-stream retry handles failures that occur after the stream has started producing chunks.

### Orphaned Message Prevention

The user's message is saved before the input guard and the tool loop, so every turn that ends in an error after that point saves an **error-marker assistant message**. Without one, the question reloads with no answer at all, in admin chat, the embed widget, the consumer API, the trace and the conversations list.

The endings that save one, each with its own `errorCode`:

| Ending                                                                                                                                          | Where                                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| A thrown failure: a provider error (fallbacks exhausted, truncation, a spend cap), a crash                                                      | the outer catch (`internal_error` for a crash) |
| A privacy refusal under `block` (`privacy_blocked*`, `privacy_confidential*`)                                                                   | the outer catch, after leaving the turn out    |
| `input_blocked` (input guard in `block`)                                                                                                        | before the tool loop                           |
| `tool_loop_cap`                                                                                                                                 | after the tool loop                            |
| A budget refusal at the re-check between tool calls (`budget_exceeded` and the other cap codes), which also sends the `budget_exceeded` webhook | in the loop, for a non-local provider          |
| `output_blocked` (output guard in `block`)                                                                                                      | in the loop, terminal turn                     |
| `citation_required` (citation guard in `block`)                                                                                                 | in the loop, terminal turn                     |

- `role: 'assistant'`, `content: '[An error occurred and the response could not be completed.]'`, `metadata: { error: true, errorCode, privacy? }`. The text is fixed: a blocked reply is never saved, in the marker or anywhere else.
- One helper (`persistErrorMarker`) saves it on every ending. An in-try ending goes through `endWithError(code, message)`, which saves it and then returns the event to yield, so the row is saved **before** the `error` event: a client that stops reading at the error (the embed widget does) still leaves it saved (t-1040). A new ending after the user's message must use it, never a bare `yield errorEvent(...)`.
- Only persisted when `conversationId` is set, that is once the conversation exists, so a marker can stand without a question before it: an opening turn saves no user row, and a failure thrown between creating the conversation and saving the user's message (that write itself failing, say) still reaches the catch. The `ChatError` endings (`agent_not_found`, `conversation_not_found`, the conversation caps) and the refusal of a reached budget before the turn come before the user's message is saved, and save none.
- Persist failure is caught and logged — it never masks the original error.
- Every history reader and the summariser leave markers out (`isLeftOutOfHistory`), so the model never sees one. A marker is still a stored row, so it counts toward `maxMessagesPerConversation`.
- The per-turn cost cap is not an error ending: it saves the partial reply with `endedReason: 'budget_exceeded'` instead (see [Per-turn cost cap](#per-turn-cost-cap-improvement-39--runaway-loop-guard)).

## Conversation and Message Caps

Configurable limits prevent unbounded storage growth. Both are read from `AiOrchestrationSettings` (singleton, `slug = 'global'`):

| Setting                      | Enforced where                     | Error code                        |
| ---------------------------- | ---------------------------------- | --------------------------------- |
| `maxConversationsPerUser`    | Before creating a new conversation | `conversation_cap_reached`        |
| `maxMessagesPerConversation` | After loading history, before send | `conversation_length_cap_reached` |

- `null` (default) means unlimited — no cap is enforced.
- Conversation cap counts active conversations for the same user + agent pair.
- Message cap uses `prisma.aiMessage.count()` against the limit (not `history.length`, which is capped at 200).
- Both throw `ChatError` so the client receives a typed `{ type: 'error', code, message }` SSE event.

## Error Handling & Resilience

See [Resilience](./resilience.md) for full details. Key points for the chat handler:

- **Provider fallback**: `getProviderWithFallbacks()` checks circuit breakers and falls back through `agent.fallbackProviders` before throwing `all_providers_exhausted`.
- **Mid-stream retry**: if a stream fails after starting, automatically retries with the next fallback provider (up to 2 retries). Emits `provider_retry` warning event.
- **Circuit breaker**: `getBreaker(slug).recordSuccess()` / `.recordFailure()` called after each LLM turn.
- **Budget warning**: at 80% usage, yields `{ type: 'warning', code: 'budget_warning' }` before continuing.
- **Input guard**: `scanForInjection(message)` runs on every user message. If the score exceeds the configured threshold, yields `{ type: 'error', code: 'input_blocked' }` and aborts the stream. Below-threshold matches are logged as warnings.
- **Error sanitization**: the catch-all yields `{ type: 'error', code: 'internal_error', message: 'An unexpected error occurred' }` — raw provider/SDK errors are logged server-side only via `logger.error`.

## Related Documentation

- [Orchestration Overview](./overview.md) — domain entry point
- [LLM Providers](./llm-providers.md) — the Phase 2a provider abstraction the handler streams from
- [Capabilities](./capabilities.md) — the Phase 2b dispatcher the handler invokes on tool calls
- [Resilience](./resilience.md) — circuit breaker, fallback, budget UX, input guard
- `.claude/docs/agent-orchestration.md` — architectural brief
- `types/orchestration.ts` — `ChatEvent`, `TokenUsage`, `CostOperation`, `AgentWithCapabilities`
- `prisma/schema/` — `AiAgent`, `AiConversation`, `AiMessage`
