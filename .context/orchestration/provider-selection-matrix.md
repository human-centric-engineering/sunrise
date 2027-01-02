# Provider Selection Matrix

DB-managed registry of LLM provider **models** with tier classification, capability ratings, and a decision heuristic for assigning models to agent roles. Each row represents a single model (e.g. "Claude Opus 4.6", "GPT-4o-mini", "Voyage 3") rather than a provider.

## Dynamic system-agent resolution

Sunrise's [platform agents](./platform-agents.md) (`pattern-advisor`, `quiz-master`, `mcp-system`, the evaluation judges and case generator, `provider-model-auditor`, `audit-report-writer`) are created with empty `provider`/`model` strings; the cleanup assistant alone is pinned at creation when a reachable tool-using model exists. Provider and model are the org's, so the reconcile never overwrites them. At runtime, `lib/orchestration/llm/agent-resolver.ts` fills those bindings from:

1. The first active `AiProviderConfig` row whose `apiKeyEnvVar` is set in `process.env` (or whose row is `isLocal`).
2. The saved `AiOrchestrationSettings.defaultModels.chat` for the model id. With none saved the call is refused (`NoDefaultModelConfiguredError`): `computeDefaultModelMap()` only suggests a model on the settings form.

The setup wizard writes `defaultModels.chat` and `.embeddings` based on the operator's chosen provider, so a fresh install picks up sensible defaults automatically once a provider is configured. Explicit `agent.provider`/`.model` always wins; the empty-string fallback is reserved for platform agents.

This is the seam that makes Sunrise provider-agnostic on a fresh install. The 47-row matrix in `009-provider-models.ts` remains the **catalogue** that powers the recommender below.

## Quick Start

```typescript
import { recommendModels } from '@/lib/orchestration/llm';

// "What model should I use for a reasoning-heavy agent?"
const recs = await recommendModels('thinking', { limit: 3 });
// → [{ slug: 'anthropic-claude-opus-4-6', providerSlug: 'anthropic', score: 90, reason: '...' }, ...]

// Embedding model recommendations
const embedRecs = await recommendModels('embedding', { limit: 3 });
```

## Architecture

**`AiProviderModel`** (Prisma model) stores per-model characteristics. Separate from `AiProviderConfig` (which stores operational config: API keys, base URLs).

Relationship: soft link via `providerSlug` matching `AiProviderConfig.slug`. A model entry can exist without a config (landscape entry), and a config can exist without model entries (custom/private provider).

### Data Flow

```
Seed (~36 defaults) → AiProviderModel table → provider-selector.ts → API endpoints → Admin UI
                            ↑
                     Admin CRUD (UI/API)
```

### Update Strategy

- **Seed-managed** (`isDefault: true`): ~36 default model entries populated by `009-provider-models.ts`. Re-seeding updates these rows.
- **Admin-managed** (`isDefault: false`): Once an admin edits a seed model, `isDefault` flips to `false` and future seeds skip it. Admin-created models are always `isDefault: false`.
- **Not served** (`RETIRED_SEED_MODELS`, t-1041): a seeded model its vendor does not serve leaves the seed, and a re-seed retires an install's seed-managed row for it, found by provider and model id: on 2026-11-20 or the day already recorded, with the successor already recorded while it qualifies or else its replacement on the same provider, and turned off ([Model lifecycle](./llm-providers.md#model-lifecycle)). A row whose slug the seed now gives its replacement is first moved aside (`-not-served` appended to its slug); pins name provider and model id, so nothing that uses it changes. Whatever still uses it shows on the model's page and in config health, and moves with **Move uses**. Claude Opus 4 and Sonnet 4 (replaced by 4.6), o3-mini (replaced by o3) and the dotted `claude-haiku-4.5` (replaced by `claude-haiku-4-5`) went this way on 2026-11-20. A row an admin has edited is left as it is. A seeded model whose provider and id another row already holds is skipped with a warning rather than failing the seed.

## Capability Tier Classification

Models carry a single `tierRole` describing what they're FOR (capability tier) plus a `deploymentProfiles` array describing where they run (deployment locus). The two are orthogonal — Qwen2.5-72B is `tierRole: 'thinking'` AND `deploymentProfiles: ['sovereign']`.

| Tier | Role               | Use When                                                             | Example Models                                                                          |
| ---- | ------------------ | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 1    | **Thinking**       | Complex planning, multi-step reasoning, decomposition                | Claude Opus 4.6, GPT-5, Gemini 2.5 Pro, Qwen 2.5 72B (sovereign-deployable)             |
| 2    | **Worker**         | Tool execution, summarisation, transformations, cheap parallel tasks | Claude Sonnet 4.6, GPT-4.1, DeepSeek Chat, Grok 3, Llama 3.3 70B (sovereign-deployable) |
| 3    | **Infrastructure** | Scaling, latency-sensitive loops, high-throughput                    | Claude Haiku 4.5, GPT-4o-mini, Groq Llama 3.3                                           |
| 4    | **Control Plane**  | Fallback logic, A/B testing, cost routing, enterprise compliance     | OpenRouter Auto, Bedrock Claude, Azure GPT-4o                                           |
| E    | **Embedding**      | Vector embeddings for knowledge base and semantic search             | text-embedding-3-small, Voyage 3, Mistral Embed                                         |

The deployment-locus signal — previously baked into a `local_sovereign` tier — now lives in the `deploymentProfiles` array. Self-hosted open-weight models still appear in the matrix; they just carry their actual capability tier (thinking / worker) plus `['sovereign']` rather than collapsing both axes into a single tier value. See `.context/orchestration/meta/architectural-decisions.md` §3.11.

## Decision Heuristic

When assigning a model in an agent system:

| Condition                         | Recommendation                                                          |
| --------------------------------- | ----------------------------------------------------------------------- |
| If it **thinks**                  | Use frontier models (Tier 1)                                            |
| If it **does**                    | Use cheap/open models (Tier 2)                                          |
| If it **loops fast**              | Use infra providers (Tier 3)                                            |
| If it **must not fail**           | Route via aggregators (Tier 4)                                          |
| If it **must stay private**       | Filter by `deploymentProfiles ⊇ ['sovereign']`; tier choice is separate |
| If it **needs vector embeddings** | Use embedding models (Tier E)                                           |

### Programmatic API

```typescript
type TaskIntent = 'thinking' | 'doing' | 'fast_looping' | 'high_reliability' | 'private' | 'embedding';

const recs = await recommendModels(intent, { limit?: number; includeInactive?: boolean });
// Returns ModelRecommendation[] sorted by score desc, then slug asc (deterministic tiebreaker)
```

Scoring for chat intents (`thinking`, `doing`, `fast_looping`, `high_reliability`): primary factor is `tierRole` match (60 points), secondary tiebreaker from the relevant dimension (up to 30 points), tertiary tiebreaker from `contextLength` (up to 6 points). Non-matching tiers score 0 + secondary only. Models with equal scores are sorted alphabetically by slug for deterministic ordering.

Scoring for private intent: primary factor is `deploymentProfiles.includes('sovereign')` (60 points — was `tierRole === 'local_sovereign'` until 2026-05-16; deployment locus is now its own axis), strong `local` preference (30pts for `local: true`), `costEfficiency` secondary (up to 5pts per level), `contextLength` tertiary (2pts per level). Tier role does not gate scoring for this intent — a sovereign-deployable thinking-tier model and a sovereign-deployable worker-tier model both score the same on the primary factor.

Scoring for embedding intent: `schemaCompatible` (40pts), `costEfficiency` (21pts), `quality` (20pts), `hasFreeTier` (10pts), `local` preference (5pts). Models with `quality: null` are treated as `'medium'`.

## Model Dimensions

| Dimension                                                  | Values                                                                                                                                                                                    | Purpose                                                                                                                                                                                                                                       |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tierRole`                                                 | thinking, worker, infrastructure, control_plane, embedding                                                                                                                                | Capability tier — what the model is FOR. Orthogonal to `deploymentProfiles`.                                                                                                                                                                  |
| `deploymentProfiles`                                       | Array of one or more: `hosted`, `sovereign`                                                                                                                                               | Deployment locus — WHERE the model runs. `hosted` = vendor API; `sovereign` = operator infrastructure. A model can carry both. Split out of `tierRole` 2026-05-16; see `.context/orchestration/meta/architectural-decisions.md` §3.11.        |
| `capabilities`                                             | Subset of `MODEL_CAPABILITIES` (`chat`, `reasoning`, `embedding`, `audio`, `image`, `moderation`, `vision`, `documents`). `unknown` is catalogue-only — the matrix Zod schema rejects it. | Engine paths: `chat`/`reasoning` → `provider.chat()`; `embedding` → `provider.embed()`; `audio` → `provider.transcribe?()`. `image`/`moderation` are storage-only — the engine does not invoke them (UI surfaces a "Storage-only" indicator). |
| `providerSlug`                                             | String                                                                                                                                                                                    | Groups models by provider                                                                                                                                                                                                                     |
| `modelId`                                                  | String                                                                                                                                                                                    | API model identifier                                                                                                                                                                                                                          |
| `reasoningDepth`                                           | very_high, high, medium, none                                                                                                                                                             | Complexity of reasoning tasks it handles                                                                                                                                                                                                      |
| `latency`                                                  | very_fast, fast, medium                                                                                                                                                                   | Response speed characteristics                                                                                                                                                                                                                |
| `costEfficiency`                                           | very_high, high, medium, none                                                                                                                                                             | Cost per token/request                                                                                                                                                                                                                        |
| `contextLength`                                            | very_high, high, medium, n_a                                                                                                                                                              | Maximum context window                                                                                                                                                                                                                        |
| `toolUse`                                                  | strong, moderate, none                                                                                                                                                                    | Function/tool calling capability                                                                                                                                                                                                              |
| `paramProfile`                                             | openai-legacy, openai-reasoning, anthropic, gemini (nullable)                                                                                                                             | Wire-level parameter convention. Drives whether the OpenAI-compatible provider sends `max_tokens` vs `max_completion_tokens` and whether `temperature` is honoured. When null, the runtime falls back to `deriveParamProfile()`.              |
| `bestRole`                                                 | Free text                                                                                                                                                                                 | Recommended role in agent architectures                                                                                                                                                                                                       |
| `dimensions`                                               | Integer (nullable)                                                                                                                                                                        | Embedding vector dimensions                                                                                                                                                                                                                   |
| `schemaCompatible`                                         | Boolean (nullable)                                                                                                                                                                        | Compatible with pgvector(1536) schema                                                                                                                                                                                                         |
| `costPerMillionTokens`                                     | Float (nullable)                                                                                                                                                                          | One rate for every token: an embedding model's price, or a chat model's blended `(input + output) / 2` fallback where no split price is set                                                                                                   |
| `inputCostPerMillionTokens` / `outputCostPerMillionTokens` | Float (nullable)                                                                                                                                                                          | Chat price per 1M input / output tokens (t-774). Set as a pair; win over the blended rate for chat cost. A model in the built-in price list keeps its built-in price.                                                                         |
| `hasFreeTier`                                              | Boolean (nullable)                                                                                                                                                                        | Whether a free tier is available                                                                                                                                                                                                              |
| `local`                                                    | Boolean                                                                                                                                                                                   | Runs locally (Ollama, etc.)                                                                                                                                                                                                                   |
| `quality`                                                  | high, medium, budget (nullable)                                                                                                                                                           | Embedding quality tier                                                                                                                                                                                                                        |

**Audit fields** (returned by API, not editable via admin form): `metadata` (JSON, nullable), `createdBy` (user ID), `createdAt`, `updatedAt`.

## API Endpoints

### CRUD

| Method | Path                                                          | Purpose                                                                                                                                                                                                                            |
| ------ | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/v1/admin/orchestration/provider-models`                 | Paginated list with filters (`tierRole`, `capability`, `providerSlug`, `isActive`, `q`)                                                                                                                                            |
| POST   | `/api/v1/admin/orchestration/provider-models`                 | Create one (sets `isDefault: false`)                                                                                                                                                                                               |
| POST   | `/api/v1/admin/orchestration/provider-models/bulk`            | Create up to 50 in one request — `{ providerSlug, models: [...] }`. `skipDuplicates: true` for partial success. Distinguishes `already_in_matrix` from `already_in_matrix_inactive` in the response. Used by the discovery dialog. |
| GET    | `/api/v1/admin/orchestration/provider-models/:id`             | Single model with `configured` status                                                                                                                                                                                              |
| PATCH  | `/api/v1/admin/orchestration/provider-models/:id`             | Update (flips `isDefault` to `false` on edit)                                                                                                                                                                                      |
| DELETE | `/api/v1/admin/orchestration/provider-models/:id`             | Soft delete (`isActive = false`)                                                                                                                                                                                                   |
| GET    | `/api/v1/admin/orchestration/discovery/models?providerSlug=X` | Fan-out across `provider.listModels()` + cached OpenRouter; returns merged candidates with `inMatrix`, `inferredCapability`, and heuristic-derived `suggested.*` defaults. Powers the discovery dialog.                            |

**PATCH no-op short-circuit:** When the request body contains no user-supplied fields (and the model is not seed-managed), PATCH returns the current model without writing to the database or invalidating the cache.

**Soft delete behaviour:** DELETE sets `isActive = false` (no `deletedAt` column). If the model is already inactive, DELETE returns `{ deleted: true }` immediately without a DB write. Inactive models are excluded from the matrix and `recommendModels()` by default. Agents that explicitly reference a deactivated model still resolve at runtime — the model is hidden from selection UI but not blocked from use.

### Recommendations

| Method | Path                                                                    | Purpose                |
| ------ | ----------------------------------------------------------------------- | ---------------------- |
| GET    | `/api/v1/admin/orchestration/provider-models/recommend?intent=thinking` | Scored recommendations |

Query params: `intent` (required), `limit` (optional, default 5).

Response includes `recommendations[]` and a `heuristic` object with human-readable rules.

## Admin UI

- **Flat table** (`/admin/orchestration/provider-models`): Filterable by provider, tier, capability (Chat/Embedding/All). Sortable columns with capability badges and configured-status dots.
- **Create** — discovery dialog mounted from the matrix tab's "Discover models" button. Fans out across `provider.listModels()` + the cached OpenRouter catalogue, auto-derives every matrix field via heuristics, presents a per-row review step, and POSTs the batch to `/provider-models/bulk` (1–50 rows per request, partial-success via `skipDuplicates`). The legacy `/provider-models/new` route now redirects to the matrix tab. See [orchestration-provider-models.md — Adding models](../admin/orchestration-provider-models.md#adding-models).
- **Edit** (`/admin/orchestration/provider-models/:id`): Pre-filled form, warns about `isDefault` flip.

## Embedding Model Integration

Embedding models are stored in the same `AiProviderModel` table with `capabilities: ['embedding']` and `tierRole: 'embedding'`. The Knowledge Base "Compare Embedding Providers" modal fetches from the DB via `getEmbeddingModels()`, which falls back to a static array if the DB is unavailable.

The `embedding-models/` API endpoint queries `AiProviderModel` where `capabilities` includes `'embedding'`, mapping rows to the `EmbeddingModelInfo` shape for backward compatibility.

## Caching

`provider-selector.ts` caches all models in memory with a 60-second TTL (same pattern as `settings-resolver.ts`). Cache is invalidated by `invalidateModelCache()`, called from POST/PATCH/DELETE routes.

## Testing

```bash
# Unit tests (scoring algorithm, caching)
npx vitest run tests/unit/lib/orchestration/llm/provider-selector

# Integration tests (API endpoints, auth, validation)
npx vitest run tests/integration/api/v1/admin/orchestration/provider-models
```

## Model Audit Workflow

The Provider Model Audit is an AI-powered workflow that evaluates model entries for accuracy, proposes changes for admin review, discovers new models released by providers, and detects deprecated or discontinued models for deactivation. It serves a dual purpose:

1. **Genuinely useful** — catches stale ratings, deprecated models, and inaccurate classifications by having an LLM evaluate each entry against its knowledge of current model capabilities. Also identifies new models from providers that are not yet in the registry and proposes them for addition, and detects deprecated/discontinued models for deactivation (all with human approval).

2. **Framework reference implementation** — exercises 13 of 17 orchestration step types end-to-end (including the `supervisor` and `report` steps added on the `feat/workflow-supervisor` branch), proving the engine, approval queue, capability dispatch, budget enforcement, SSE streaming, and post-hoc audit work together.

### Step types exercised

| Step Type           | Pattern               | What It Tests                                                                                    |
| ------------------- | --------------------- | ------------------------------------------------------------------------------------------------ |
| `llm_call`          | Prompt Chaining       | Structured JSON output, template interpolation                                                   |
| `rag_retrieve`      | RAG                   | Knowledge base search, similarity threshold                                                      |
| `route`             | Routing               | LLM classification branching (chat/embedding/mixed)                                              |
| `parallel`          | Parallelisation       | Concurrent analysis + discovery branches                                                         |
| `guard`             | Guardrails            | Enum value validation gate                                                                       |
| `reflect`           | Reflection            | Draft-critique-revise loop                                                                       |
| `evaluate`          | Evaluation            | Quality scoring against rubric                                                                   |
| `agent_call`        | Multi-Agent / A2A     | Delegation to `provider-model-auditor` + `audit-report-writer` agents                            |
| `external_call`     | —                     | Optional Brave web search enrichment                                                             |
| `human_approval`    | HITL                  | Execution pause, approval queue, resume flow                                                     |
| `tool_call`         | Tool Use              | `apply_audit_changes` + `add_provider_models` + `deactivate_provider_models` capability dispatch |
| `supervisor`        | Evaluation (post-hoc) | Independent judge audit of the executed workflow with evidence-cited verdict                     |
| `report`            | —                     | Deterministic Markdown render of the trace for the notification body                             |
| `send_notification` | —                     | Email notification with supervisor verdict + agent narrative + deterministic step report         |

### Trigger

"Audit Models" button on `/admin/orchestration/provider-models` opens a dialog with model selection checkboxes. On submit the dialog calls `POST /workflows/:id/execute`, captures the `executionId` from the SSE stream's `workflow_started` event, and **swaps its body for an inline live-progress panel** — the operator stays on the providers page while the audit runs. From there:

- "Run in background" closes the dialog and writes the execution id to `localStorage` under `sunrise.orchestration.in-flight-execution.v1`. The peek banner mounted in `app/admin/layout.tsx` picks the handoff up; the banner returns `null` when the localStorage entry is empty, so in practice it surfaces only while an orchestration run is in flight.
- "View full details" navigates to `/admin/orchestration/executions/:id` for the canonical detail view.
- When the run pauses for human approval, the inline panel renders the prompt as markdown with notes/reason inputs and approve/reject buttons that hit the standard execution endpoints.

### Files

| File                                                                    | Purpose                                                              |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `prisma/seeds/data/templates/provider-model-audit.ts`                   | 19-step DAG template definition                                      |
| `prisma/seeds/010-model-auditor.ts`                                     | Seeds the 3 audit capabilities and the workflow                      |
| `lib/orchestration/agents/platform-agent-definitions/model-auditor.ts`  | Both agent definitions (install org only), with capability bindings  |
| `lib/orchestration/capabilities/built-in/apply-audit-changes.ts`        | Capability that applies approved changes                             |
| `lib/orchestration/capabilities/built-in/add-provider-models.ts`        | Capability that adds approved new models                             |
| `lib/orchestration/capabilities/built-in/deactivate-provider-models.ts` | Capability that deactivates deprecated models                        |
| `components/admin/orchestration/audit-models-dialog.tsx`                | Model selection + trigger dialog (hosts inline progress post-submit) |
| `components/admin/orchestration/execution-progress-inline.tsx`          | Embeddable live-progress panel reused by the dialog                  |
| `components/admin/orchestration/in-flight-execution-banner.tsx`         | Cross-page peek banner for backgrounded runs                         |
| `lib/orchestration/in-flight-execution.ts`                              | Versioned localStorage key + handoff `InFlightExecutionRef` shape    |
| `lib/orchestration/trace/approval-prompt.ts`                            | Pulls the awaiting `human_approval` step's prompt out of the trace   |

## Related

- [LLM providers (runtime)](./llm-providers.md) — provider abstraction, model registry, cost tracking
- [Provider management pages](../admin/orchestration-providers.md) — operational config UI
- [Admin API reference](./admin-api.md) — full endpoint catalogue
