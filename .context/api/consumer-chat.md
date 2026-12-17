# Consumer Chat API

End-user-facing chat endpoints for interacting with publicly visible AI agents. These endpoints are separate from the admin orchestration API and provide a minimal, safe surface for authenticated consumers.

**Base path:** `/api/v1/chat`
**Authentication:** Every endpoint requires an authenticated session (`withAuth` in `lib/auth/guards.ts`). Any role is accepted (not admin-only). Unauthenticated callers get `401`.
**Agent visibility:** Agents with `visibility = 'public'` or `'invite_only'` (with valid invite token) and `isActive = true` are accessible. Internal agents return `404`.
**Rate limiting:** Chat stream uses `consumerChatLimiter` (10 msg/min per user) + `apiLimiter` (100 req/min per IP). Other endpoints use `apiLimiter` for mutations only.

## Quick reference

| Endpoint                                           | Method | Purpose                                          |
| -------------------------------------------------- | ------ | ------------------------------------------------ |
| `/chat/stream`                                     | POST   | Streaming chat turn (SSE)                        |
| `/chat/agents`                                     | GET    | List publicly available agents                   |
| `/chat/agents/:slug/validate-token`                | POST   | Validate an invite token                         |
| `/chat/conversations`                              | GET    | List user's own conversations                    |
| `/chat/conversations/search`                       | GET    | Search conversations by content                  |
| `/chat/conversations/:id`                          | GET    | Single conversation detail                       |
| `/chat/conversations/:id`                          | DELETE | Delete own conversation                          |
| `/chat/conversations/:id/messages`                 | GET    | Messages for a conversation                      |
| `/chat/conversations/:id/messages/:messageId/rate` | POST   | Rate an assistant message                        |
| `/embed/widget-config`                             | GET    | Embed widget appearance + voice-input flag       |
| `/embed/chat/stream`                               | POST   | Streaming chat turn for embed widget (SSE)       |
| `/embed/speech-to-text`                            | POST   | Speech-to-text — multipart audio in (embed only) |

## Endpoints

### POST `/chat/stream`

Start or continue a streaming chat conversation with a public agent.

**Request body** (`consumerChatRequestSchema`):

```jsonc
{
  "message": "string (1–50000 chars, required)",
  "agentSlug": "string (required — must match a public, active agent)",
  "conversationId": "string (optional — CUID of existing conversation to continue)",
  "inviteToken": "string (optional — required for invite_only agents)",
  "attachments": "[{ name, mediaType, data }] (optional — max 10 per turn; ~5MB per item; ~25MB combined; base64-encoded)",
  "scope": "{ [key: string]: string } (optional — opaque scope carrier; bounded: ≤32 entries, keys ≤100 chars, values ≤500 chars)",
}
```

**`scope` carrier.** An optional opaque `Record<string, string>` threaded verbatim into every capability dispatch this turn as [`CapabilityContext.scope`](../orchestration/capabilities.md#dispatch-scope-carrier-capabilitycontextscope). Core names no keys and no built-in reads it — **inert in vanilla Sunrise**. A fork uses it to surface-scope a conversation (e.g. `{ module, role }`) without shadowing this route. Because the value arrives on an untrusted end-user request it is bounded here (unlike the admin/persisted carrier). **Security:** a fork that reads `scope` to make an _access_ decision must re-validate it against the user's real entitlements server-side — a consumer-supplied scope is a routing/context hint, never proof of authorization. The platform holds to that itself: this carrier is threaded with `hintScope()` rather than `platformScope()`, so it can never bind the arguments of a capability that declared [`scopedBy`](../orchestration/capabilities.md#the-scope-binding-scopedby-dispatch-steps-4b--7a) — an earlier cut of that feature armed on the presence of a scope map alone, which let an end user set `priority` on every `escalate_to_human` call (#586).

**Response:** `text/event-stream` (SSE). Events follow the same shape as the admin chat stream:

| Event type           | Payload                                                     | Description                                                                                                                                                                                                                                                                                                                                                        |
| -------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `start`              | `{ conversationId, messageId }`                             | Conversation created/resumed                                                                                                                                                                                                                                                                                                                                       |
| `content`            | `{ delta }`                                                 | Text chunk from the agent                                                                                                                                                                                                                                                                                                                                          |
| `status`             | `{ message }`                                               | Progress indication (e.g. tool running)                                                                                                                                                                                                                                                                                                                            |
| `capability_result`  | `{ capabilitySlug, result }`                                | Single capability returned data                                                                                                                                                                                                                                                                                                                                    |
| `capability_results` | `{ results: [{ capabilitySlug, result }, ...] }`            | Parallel capabilities returned data                                                                                                                                                                                                                                                                                                                                |
| `content_reset`      | `{ reason }`                                                | Provider fallback — clear accumulated text                                                                                                                                                                                                                                                                                                                         |
| `done`               | `{ tokenUsage, costUsd, provider?, model?, finishReason? }` | Turn complete. `finishReason: 'length'` means the answer was **cut off** at the token cap — a fragment, not a complete reply (#594)                                                                                                                                                                                                                                |
| `warning`            | `{ code, message }`                                         | Budget warning, input guard flag, or a confidential-content note (`confidential_personal`, `confidential_commercial`; §130, or `confidential_moved` when the conversation moved to the model for confidential messages), which comes just before the event that ends the turn: `done`, `budget_exceeded_per_turn` or `error`. Show it even when an `error` follows |
| `error`              | `{ code, message }`                                         | Unrecoverable error                                                                                                                                                                                                                                                                                                                                                |

**Errors:**

| Code                          | Status | When                                                                                                                                                                                                                                                   |
| ----------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NOT_FOUND`                   | 404    | Agent slug doesn't match any public, active agent                                                                                                                                                                                                      |
| `RATE_LIMIT_EXCEEDED`         | 429    | IP, user, agent, or **image attachment** rate limit exceeded                                                                                                                                                                                           |
| `VALIDATION_ERROR`            | 400    | Invalid request body                                                                                                                                                                                                                                   |
| `UNAUTHORIZED`                | 401    | No session                                                                                                                                                                                                                                             |
| `IMAGE_INVALID_TYPE`          | 415    | Image/PDF attachment magic bytes don't match the declared MIME                                                                                                                                                                                         |
| `IMAGE_DISABLED` (SSE)        | —      | Agent or global image-input toggle off; surfaced as an SSE `error` event                                                                                                                                                                               |
| `IMAGE_NOT_SUPPORTED` (SSE)   | —      | Resolved chat model lacks the `'vision'` capability                                                                                                                                                                                                    |
| `PDF_DISABLED` (SSE)          | —      | Agent or global document-input toggle off                                                                                                                                                                                                              |
| `PDF_NOT_SUPPORTED` (SSE)     | —      | Resolved chat model lacks the `'documents'` capability                                                                                                                                                                                                 |
| `ATTACHMENT_UNREADABLE` (SSE) | —      | A file the privacy layer cannot read, under `pseudonymise` / `redact` (with the agent's `sendUncheckedAttachments` off) or `block`. Nothing was saved or sent. `message` names the files, for the reader: show it, and keep their typed message (§129) |

**Image and PDF attachments.** The consumer route accepts up to 10 attachments per turn (~5 MB per item, ~25 MB combined), validates magic bytes against the declared MIME, and rate-limits the `image:user:${userId}` bucket at 20 req/min. Per-agent toggles (`enableImageInput`, `enableDocumentInput`) and global kill switches (`imageInputGloballyEnabled`, `documentInputGloballyEnabled`) gate the path. Attachment bytes are passed through to the LLM as multimodal parts and discarded — only the user's text is persisted as an `AiMessage`. A single `CostOperation = 'vision'` row records the attachment counts in metadata.

**Key files:** `app/api/v1/chat/stream/route.ts`, `lib/orchestration/chat/streaming-handler.ts`

---

### GET `/chat/agents`

List all agents available for consumer chat.

**Response:**

```jsonc
{
  "success": true,
  "data": {
    "agents": [
      {
        "id": "cuid",
        "name": "Book Advisor",
        "slug": "book-advisor",
        "description": "Ask me anything about the book",
      },
    ],
  },
}
```

Only returns `id`, `name`, `slug`, `description` — no system instructions, provider config, or other internal details are exposed.

**Key file:** `app/api/v1/chat/agents/route.ts`

---

### GET `/chat/conversations`

List the authenticated user's own conversations. Only conversations with public, active agents are returned.

**Query parameters** (`consumerConversationsQuerySchema`):

| Param       | Type   | Default | Description          |
| ----------- | ------ | ------- | -------------------- |
| `page`      | number | 1       | Page number          |
| `limit`     | number | 20      | Items per page       |
| `agentSlug` | string | —       | Filter by agent slug |

**Response:** Paginated list with `agent { id, name, slug }` and `_count { messages }`.

**Key file:** `app/api/v1/chat/conversations/route.ts`

---

### GET `/chat/conversations/:id`

Fetch a single conversation owned by the authenticated user. Returns `404` (not `403`) for conversations owned by other users or linked to non-public agents.

**Key file:** `app/api/v1/chat/conversations/[id]/route.ts`

---

### DELETE `/chat/conversations/:id`

Delete a conversation owned by the authenticated user. Messages cascade-delete via the foreign key relation. Rate limited via `apiLimiter`.

**Response:** `{ "success": true, "data": { "deleted": true } }`

**Key file:** `app/api/v1/chat/conversations/[id]/route.ts`

---

### GET `/chat/conversations/:id/messages`

Fetch messages for a conversation. Only returns safe fields: `id`, `role`, `content`, `createdAt`. Internal metadata (token counts, cost, latency) is not exposed to consumers.

**Response:**

```jsonc
{
  "success": true,
  "data": {
    "messages": [
      { "id": "cuid", "role": "user", "content": "...", "createdAt": "..." },
      { "id": "cuid", "role": "assistant", "content": "...", "createdAt": "..." },
    ],
  },
}
```

**Key file:** `app/api/v1/chat/conversations/[id]/messages/route.ts`

---

### POST `/chat/conversations/:id/messages/:messageId/rate`

Submit feedback on an assistant message (thumbs up/down). Only assistant messages in the user's own conversations with publicly visible agents can be rated.

**Request body** (`rateMessageSchema`):

```jsonc
{
  "rating": 1, // 1 = thumbs up, -1 = thumbs down
}
```

**Response:** `{ "success": true, "data": { "message": { "id": "cuid", "rating": 1, "ratedAt": "..." } } }`

Returns `404` if the conversation doesn't belong to the user, the agent is no longer public/active, or the message doesn't exist or isn't an assistant message. Rate limited via `apiLimiter`.

**Key file:** `app/api/v1/chat/conversations/[id]/messages/[messageId]/rate/route.ts`

---

### GET `/chat/conversations/search`

Search the authenticated user's conversations by message content.

**Query parameters** (`consumerConversationSearchSchema`):

| Param   | Type   | Default | Description                         |
| ------- | ------ | ------- | ----------------------------------- |
| `q`     | string | —       | Search term (1–200 chars, required) |
| `page`  | number | 1       | Page number                         |
| `limit` | number | 20      | Items per page                      |

Searches `AiMessage.content` via case-insensitive `contains` (lexical substring match) for the user's conversations. Returns paginated conversations with agent info, same shape as `/chat/conversations`. Unlike the admin search endpoint, this does not use pgvector semantic search.

**Rate limiting:** `chatLimiter` (per IP).

**Key file:** `app/api/v1/chat/conversations/search/route.ts`

---

### POST `/chat/agents/:slug/validate-token`

Check whether an invite token is valid for the given agent before attempting to chat.

**Request body:**

```jsonc
{
  "inviteToken": "string (required)",
}
```

**Response:**

```jsonc
// Valid
{ "success": true, "data": { "valid": true } }

// Invalid
{ "success": true, "data": { "valid": false, "reason": "Token has expired" } }
```

Checks: agent exists and is `invite_only`, token exists, not revoked, not expired, not past `maxUses`.

**Rate limiting:** `chatLimiter` (per IP).

**Key file:** `app/api/v1/chat/agents/[slug]/validate-token/route.ts`

### POST `/embed/speech-to-text`

Speech-to-text upload from the embed widget. Same shape as the admin transcribe endpoint, authenticated via `X-Embed-Token` instead of session.

**Auth:** `X-Embed-Token` header. The token resolves to an agent + allowed origins.
**Rate limit:** `audioLimiter` (10 req/min, keyed by `audio:embed:${embedToken}:${clientIp}`).
**CORS:** echoes the matched origin from the token's `allowedOrigins`; supports `OPTIONS` preflight.
**Runtime:** `nodejs` with `maxDuration = 60`.

**Form fields:**

| Field      | Type     | Required | Notes                                                                          |
| ---------- | -------- | -------- | ------------------------------------------------------------------------------ |
| `audio`    | `File`   | yes      | Audio bytes. Max 25 MB. Allowed MIME prefixes: `audio/{webm,mp4,mpeg,wav,ogg}` |
| `language` | `string` | no       | ISO 639-1 hint                                                                 |

The widget does not send `agentId` — the embed token is the authority on agent identity. The route injects the resolved id into the multipart body before validation.

**Success:** `200 { success: true, data: { text, durationMs, language? } }`.

**Error envelope codes:** `MISSING_TOKEN` (401), `INVALID_TOKEN` (401), `ORIGIN_DENIED` (403), `VOICE_DISABLED` (403, agent or global toggle off), `NOT_FOUND` (404), `NO_AUDIO_PROVIDER` (503), `AUDIO_TOO_LARGE` (413, including pre-parse `Content-Length` rejection), `AUDIO_INVALID_TYPE` (415), `TRANSCRIPTION_FAILED` (502).

**Behaviour:** identical to the admin path — provider resolved via `getAudioProvider()`, audio discarded after transcription, `CostOperation = 'transcription'` row written tagged to the agent. The transcript is returned to the widget for the user to review and send via the standard chat-stream path; the endpoint does not start a chat turn itself.

**Platform body-size caveat:** the 25 MB cap is Sunrise's server-side limit. Vercel deployments (Hobby and default Pro) reject bodies over **4.5 MB** at the edge before the route runs, so widget integrations that loosen the recorder cap should plan around that lower bound. Self-hosted Node / Docker deployments get the full 25 MB. See `.context/orchestration/embed.md#platform-body-size-limits` for the platform comparison table.

**Browser-side prerequisites** (enforced by the widget, not the endpoint): HTTPS or localhost (Web Audio refuses otherwise), `MediaRecorder` + `getUserMedia` support, parent site's `Permissions-Policy` allowing `microphone` (cannot be overridden from the embed). See `.context/orchestration/embed.md#voice-input` for the full client-side story and the iframe `allow="microphone"` requirement.

**Key files:** `app/api/v1/embed/speech-to-text/route.ts`, `lib/validations/transcribe.ts`, `lib/orchestration/llm/provider-manager.ts` (`getAudioProvider`).

---

## Agent Visibility Model

The `AiAgent` model has a `visibility` field with three values:

| Value         | Description                                  | Consumer access  |
| ------------- | -------------------------------------------- | ---------------- |
| `internal`    | Admin-only (default for all existing agents) | No               |
| `public`      | Visible to all authenticated users           | Yes              |
| `invite_only` | Accessible with a valid invite token         | Yes (with token) |

Admins set visibility when creating or updating agents via the admin API. The consumer endpoints filter on `visibility IN ('public', 'invite_only')`. For `invite_only` agents, the chat stream validates the invite token (not revoked, not expired, within `maxUses`).

## Validation Schemas

All consumer schemas live in `lib/validations/orchestration.ts`:

- `consumerChatRequestSchema` — POST body for `/chat/stream`
- `consumerConversationsQuerySchema` — query params for `/chat/conversations`
- `consumerConversationSearchSchema` — query params for `/chat/conversations/search`
- `agentVisibilitySchema` — `z.enum(['internal', 'public', 'invite_only'])`

## Rate Limiting

| Limiter               | Scope       | Limit   | Used by                                                           |
| --------------------- | ----------- | ------- | ----------------------------------------------------------------- |
| `consumerChatLimiter` | Per user ID | 10/min  | `/chat/stream`                                                    |
| `apiLimiter`          | Per IP      | 100/min | `/chat/stream`, DELETE operations                                 |
| `chatLimiter`         | Per IP      | —       | `/chat/conversations/search`, `/chat/agents/:slug/validate-token` |

Defined in `lib/security/rate-limit.ts`. Consumer chat is deliberately stricter than admin chat (10 vs 20 msgs/min) to protect against cost abuse by end-users.

### Per-Agent Rate Limiting

Agents with `rateLimitRpm` set (nullable Int on `AiAgent`) override the global `consumerChatLimiter` default. The per-agent limit is keyed by `${agentId}:${userId}`. When `rateLimitRpm` is null, the global limit applies.
