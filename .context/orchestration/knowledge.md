# Agent Orchestration — Knowledge Base

Document ingestion, chunking, embeddings, and vector search for the agent knowledge base. Implemented in `lib/orchestration/knowledge/` — platform-agnostic (no `next/*` imports).

**HTTP surface:** see [`admin-api.md`](./admin-api.md) — the "Knowledge Base" section covers the admin routes (`/search`, `/patterns`, `/patterns/:number`, `/documents`, `/documents/:id`, `/documents/:id/rechunk`, `/documents/:id/retry`, `/documents/:id/confirm`, `/documents/:id/chunks`, `/documents/:id/enrich-keywords`, `/documents/bulk`, `/documents/fetch-url`, `/seed`, `/tags`, `/embed`, `/embedding-status`, `/graph`, `/embeddings`).

## Embedding model & KB grouping

Two related concepts that determine where vectors live and how they're sized.

### Active embedding model

`AiOrchestrationSettings.activeEmbeddingModelId` is a nullable FK to `AiProviderModel`. When set, it's the single source of truth for which model the embedder uses and which dimension it produces; when null, the legacy provider-priority resolver runs (Voyage → OpenAI-compatible, each asked for 1536-dimension vectors). It never picks a local provider, because no local model makes vectors that wide: see [Running a local embedding model](#running-a-local-embedding-model).

`resolveActiveEmbeddingConfig()` in `embedder.ts` reads this FK, loads the matrix row, and validates six gates: model row exists, `isActive: true`, `capabilities ∋ 'embedding'`, `dimensions > 0`, a matching active `AiProviderConfig` exists, and that config has a usable `baseUrl` (Voyage gets a canonical URL when missing). Failing any gate falls back to the legacy chain with a warning log naming the gate — the picked model isn't usable, so we don't break embeddings outright. **Except a pick whose recorded width is not 1536 and whose provider is the problem** (t-1011). `getActiveEmbeddingModelSummary()` checks the model row only (active, `embedding`, a width), and such a pick is the model the corpus is being embedded with: the chain's 1536-dimension vectors from another model would be stored beside it and never match its searches. Failing the provider or base-URL gate throws `EmbeddingSetupError`, naming the model and the missing step (for a provider-slug mismatch, the slug it needs), rather than send the text to the chain's provider for nothing. A pick that fails one of the summary's own gates (inactive, no `embedding`, no width) falls back as before. A failed provider read also falls back. (The error's wording still says `embeddings:reset` sizes the columns; it no longer does — see below. The switch, §132 t-1252 to t-1254, rewrites that guidance.)

**Switching models.** The vector columns hold any width (§132 t-1251), and search reads only rows of the model in use, so a new pick never breaks a query: until the corpus is embedded again with it, search answers from the rows of that model, which at first are none. The embedding switch ([`embedding-switch.md`](./embedding-switch.md), §132) re-embeds every org's chunks beside the old vectors (t-1252), and the settings endpoint now refuses a direct change of the picked model while vectors are stored; until its cut-over lands (t-1253), the steps that change what search reads are:

1. Admin picks a new active model on the orchestration settings page. Its width must have a search index ([Embedding widths and their indexes](#embedding-widths-and-their-indexes)); search refuses one that has none.
2. Operator runs `npm run embeddings:reset` (truncates `ai_knowledge_chunk` / `ai_knowledge_document` / `ai_message_embedding` — **only those three tables**, never `db:reset`). It resizes nothing, but until the switch lands it is still the way back to a searchable corpus: nothing re-embeds the old model's rows (Generate Embeddings and the message backfill embed only what has no vector), and re-uploading an unchanged file is refused as a duplicate while its old document stands.
3. Operator re-uploads documents through the admin UI.

**A model whose vectors are not the width it was resolved at is refused before anything is stored** (`embedding_dimension_mismatch`, a `ProviderError` thrown by `embedText()` and `embedBatch()` after the call's cost is logged, since the vendor billed it). The message names the model, both widths and the remedy. It compares the vectors with the model the embedder resolved.

### Embedding widths and their indexes

`ai_knowledge_chunk.embedding` and `ai_message_embedding.embedding` are plain `vector` columns: rows of any width sit side by side, each recording the `embeddingModel`, `embeddingProvider` and `embeddingDimension` that made it. A CHECK on each table (`ai_knowledge_chunk_embedding_dimension_matches`, `ai_message_embedding_dimension_matches`) keeps `embeddingDimension` equal to the vector's own width, so a writer must record it.

An HNSW index serves one width, so each table has one **partial expression index per width**: `idx_knowledge_embedding_<N>` and `idx_message_embedding_<N>`, on `embedding::vector(N)` where `"embeddingDimension" = N`. **Core ships 768, 1024 and 1536** (`CORE_EMBEDDING_INDEX_WIDTHS` in `embedding-dimensions.ts`, the one list; drift probes A3 and A4 derive from it). No 3072 (`halfvec`) index: search refuses models wider than 2,000 (t-1251's recorded call).

**Both searches ask by model.** Before it queries, a search calls `assertSearchableEmbeddingModel({ modelId, dimensions })`, which refuses a width with no index on both tables (`EmbeddingWidthNotIndexedError`, naming the width and this recipe) — never a sequential scan in its place. Whether a width has an index is read from `pg_indexes` (`isEmbeddingWidthSupported(width)`), so an app's own index counts with no code change. Knowledge search checks a pinned model before it embeds the query, so a refusal costs nothing. The SQL the guard admits (`embeddingSearchSql`) is the one both searches use:

```sql
WHERE (c."embeddingModel" = $model OR c."embeddingModel" IS NULL) AND c."embeddingDimension" = N
  AND (CASE WHEN c."embeddingDimension" = N THEN (c.embedding::vector(N) <=> $query::vector(N)) END) < $threshold
ORDER BY (c.embedding::vector(N) <=> $query::vector(N))
```

A row of another model is never compared, whatever its width; two models of the same width do not see each other's rows. Rows with no recorded model (from before the column existed) count as the model in use, as they always were. `N` is written into the SQL, never bound: a cast's width cannot be a parameter, and the planner proves a partial index's predicate only against a constant.

**What the indexes serve.** Conversation search orders by the distance alone, so its width's index serves it. Knowledge search's default ranking orders by distance plus a keyword boost, and hybrid by a blended score; no HNSW index can serve either order, so knowledge search scans the model's rows at its width and sorts them, exactly as before (the old single index served it no better). Whether to make it approximate for scale is an open call on t-1251.

#### Adding an index for another width

A model whose width core does not index (say `nomic-embed-text` truncated to 512, or a 384-wide local model) needs one index on each table, in **your app's own migration** — never an edit to Sunrise's:

```sql
-- prisma/migrations/<timestamp>_embedding_width_384/migration.sql
CREATE INDEX "idx_knowledge_embedding_384"
    ON "ai_knowledge_chunk" USING hnsw (("embedding"::vector(384)) vector_cosine_ops)
    WITH (m = 16, ef_construction = 64)
    WHERE "embeddingDimension" = 384;

CREATE INDEX "idx_message_embedding_384"
    ON "ai_message_embedding" USING hnsw (("embedding"::vector(384)) vector_cosine_ops)
    WITH (m = 16, ef_construction = 64)
    WHERE "embeddingDimension" = 384;
```

**Upgrading an install already on such a width** (its columns sized by the old `embeddings:reset`): the width-free migration keeps the vectors and records their width, but core builds no index for it, so ship this migration with the upgrade or search refuses the model. `SELECT DISTINCT "embeddingDimension" FROM ai_knowledge_chunk` shows the widths stored.

The names, the cast and the `WHERE` must be exactly these: search finds the index by name and checks the definition, and the planner uses it only when the cast and predicate match the query. Widths up to 2,000 only. Add a drift probe for each in `lib/app/db-drift.ts` (`indexExists('idx_knowledge_embedding_384', 'WHERE ("embeddingDimension" = 384)')`), and strip any `DROP INDEX` for them from a generated migration.

### Running a local embedding model

A local model keeps document and reply text on infrastructure you run. It is the remedy for the LLM privacy layer's `local_only` embeddings policy, which refuses every embedding to a provider that is not local ([LLM Privacy Layer → Embeddings](../privacy/llm-privacy-layer.md#embeddings)). Checked end to end on 2026-11-13 with Ollama 0.40.16 and `nomic-embed-text`, under `pseudonymise` with `local_only` (t-1011): upload, search, and a chat reply's embedding through the backfill.

**Order matters.** Set the provider up and pick its model before anything is embedded with it.

1. **Run the model.** Install Ollama, start it, and pull the model: `ollama pull nomic-embed-text` (about 275 MB; 768 dimensions). `mxbai-embed-large` (1,024) is the other seeded choice.
2. **Add the provider** under Orchestration → Providers → **Ollama**. Keep the preset slug, `ollama-local`. The base URL is `http://localhost:11434/v1`, **Local** is on, and no key is needed.
3. **Pick the model** on Orchestration → Settings → Active embedding model. A picked model is used only through an active provider whose slug is the model's provider slug, and the seeded Ollama rows are filed under `ollama-local`. A model you add yourself needs its real `dimensions` and the `embedding` capability.
4. **Run `npm run embeddings:reset`.** It empties `ai_knowledge_chunk`, `ai_knowledge_document` (with its tags, agent grants and revisions) and `ai_message_embedding`. It no longer resizes anything — search reads only the picked model's rows, so old rows are ignored, not broken — but nothing re-embeds them either, so until the switch lands (§132 t-1252) emptying and re-uploading is how the corpus comes back. `nomic-embed-text` (768) and `mxbai-embed-large` (1,024) have core indexes.
5. **Put the corpus back.** Re-upload every document. The patterns knowledge comes back from the knowledge page's manage tab: **Load Patterns**, then **Generate Embeddings**. Chat replies are embedded again by the backfill, newest first, 25 per org per 15-minute tick.

**The switching cost** is step 4 and step 5. The stored vectors were made by a different model and cannot be searched with this one, so every change of model, either way, needs the corpus uploaded and embedded again. Back up the tables first if you may switch back: `pg_dump --data-only` of the tables above, restored after a reset, brings the old vectors back without paying to embed them again.

**Adding Ollama changes nothing until its model is picked.** An install that relied on a bare `OPENAI_API_KEY` is told to add OpenAI as a provider first, not to pick the local model and empty its knowledge base. With no model picked, the chain never picks a local provider (t-1011), so an install that adds Ollama to try a local chat model keeps embedding with its OpenAI-compatible provider. An install whose only provider is local is told to pick its model (`EmbeddingSetupError`, a `NoProviderConfiguredError`). The embedding status reports `none_configured` with the step in `providerSetupMessage`, and the knowledge page's banner shows it in place of "add a provider", which would send the operator to a cloud vendor, even when every chunk is embedded (a search still embeds its query). An org whose policy refuses every provider the fallback could use is told the same when a local provider is set up: the pick is not filtered by the rule. An install that added Ollama to keep text local, and forgot step 3, keeps using the provider it had: under the `local_only` policy the privacy layer refuses that call (`EMBEDDINGS_LOCAL_ONLY`), and the privacy settings page warns that the embedder is not local.

**Long inputs are cut, not refused.** Ollama embeds the first 2,048 tokens of `nomic-embed-text` input and drops the rest without an error (16,000 characters were accepted). Knowledge chunks are well under that. A long chat reply, which the embedder cuts at 8,000 characters, may lose its last part.

#### Where the model runs

**On the same host** (an always-on server or container): the base URL is on loopback. The URL guard (`checkSafeProviderUrl()`, `lib/security/safe-url.ts`) refuses loopback unless the provider is marked **Local**. In Docker Compose, the app container's loopback is not the host's, so use the Ollama service's name (`http://ollama:11434/v1`), which the next shape covers.

**A shared box serving several apps:** reach it by a private DNS name (`http://embeddings.internal:11434/v1`). The URL guard reads the URL's text only:

| Base URL                                      | Guard                                   |
| --------------------------------------------- | --------------------------------------- |
| `http://localhost:11434/v1`, **Local** on     | Accepted                                |
| `http://localhost:11434/v1`, **Local** off    | Refused (`loopback_not_allowed`)        |
| `http://10.0.5.12:11434/v1`, either way       | Refused (`private_ip`)                  |
| `http://embeddings.internal:11434/v1`, any IP | Accepted, whatever the name resolves to |

The last row is an accepted risk, stated in `safe-url.ts`: provider rows are install-wide and set by a platform admin, who already owns the network a name resolves into. Provider calls do not go through the connect-time check that a customer org's knowledge-URL imports and webhooks use (`lib/security/safe-dispatcher.ts`). Allowing a private IP literal is not supported. If an operator needs one, the shape is an allowlist set in the deployment's environment, not in the admin UI, so the admin-UI SSRF path stays closed.

**A box the app reaches over the internet** (typically from serverless hosting) needs TLS and a proxy in front of Ollama that checks a key, because Ollama has no authentication of its own. Create it through the API, `POST /api/v1/admin/orchestration/providers` with `isLocal: true` and `apiKeyEnvVar`: the form cannot, because its Ollama preset has no key field and no other preset is Local. The key is sent as `Authorization: Bearer …`, which is the header the proxy checks. A Local provider's default timeout is 60 seconds rather than 120; set `timeoutMs` if the round trip needs longer. Whether a serverless host can reach a private network instead depends on the host and its plan, not on Sunrise.

**What Local means.** Mark a provider Local only when it runs on infrastructure you control, so no third party sees the text. The flag exempts the provider from spend caps, from the `local_only` refusal, and, while `privacyProtectLocalProviders` is off (its default), from the privacy layer altogether. A vendor's API marked Local would receive personal data unprotected.

**Provenance.** Every chunk and message-embedding row records the `embeddingModel`, `embeddingProvider`, and `embeddingDimension` that produced its vector. Don't infer dim from model id — matryoshka-truncated `text-embedding-3-large` at 1536 shares the model id with native 3072 but is a different vector space.

### Knowledge bases

`AiKnowledgeBase` is a grouping above documents. Every `AiKnowledgeDocument.knowledgeBaseId` is required, and each org has its own default knowledge base. Two paths guarantee it exists at runtime:

1. **Seed pipeline.** `prisma/seeds/003-default-knowledge-base.ts` upserts the install org's row, `kb_default`, before `007-knowledge-chunks.ts` loads the install org's copy of the patterns knowledge into it.
2. **Runtime self-heal.** Every upload path (`uploadDocument`, `uploadDocumentFromBuffer`, `previewDocument`), and every write of a copy of the patterns knowledge, calls `getOrCreateDefaultKnowledgeBase()` to upsert the calling org's row on first use. Another org's row gets a generated id. A fork that skips `db:seed` still gets a functional upload flow.

The helper upserts by `slug` (the natural key, `'default'`), so it tolerates a pre-existing row whose `id` happens not to be `kb_default` (e.g. a fork that pre-seeded a different id). The runtime hardcoded constant `DEFAULT_KNOWLEDGE_BASE_ID` from `document-manager.ts` is the canonical id used everywhere; the helper returns the _actual_ row id, which is what the FK references.

Today the system is single-corpus — every document goes to its org's default knowledge base, and the picker UI is intentionally deferred. The model exists now so the future "per-KB embedding model" feature is a non-breaking additive change (add `embeddingSpaceId` to `AiKnowledgeBase`, route writes by space, partition chunks by physical table per dim) rather than a schema refactor. Don't build the per-KB UI until a real multi-corpus use case lands.

## Tags and Indexed Keywords

Two concepts that look similar but do different things. The current model:

| Concept              | Schema                                                                        | Purpose                                                                                      | Operator-editable?                                                                      |
| -------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| **Tags**             | `KnowledgeTag` + `AiKnowledgeDocumentTag` + `AiAgentKnowledgeTag` join tables | Access control. A `RESTRICTED` agent searches docs carrying any of its granted tags.         | Yes — Knowledge → Tags, upload zone, doc tags modal, agent form                         |
| **Indexed Keywords** | `AiKnowledgeChunk.keywords` (comma-separated string per chunk)                | BM25 ranking hints. Affects _how_ a chunk ranks for a query; never affects _who_ can see it. | Indirectly — via metadata comments in markdown, or via the Enrich Keywords admin action |

> **History.** A third "Categories" concept (`AiKnowledgeDocument.category`,
> `AiKnowledgeChunk.category`, `AiAgent.knowledgeCategories`) used to be the
> primary access-scoping mechanism. It was superseded by Tags in Phase 1
> (knowledge-access-control feature) and dropped entirely in Phase 6 —
> columns, validation schemas, search filters, the `/meta-tags` aggregator,
> and the backfill script all gone. The backup-bundle schema still accepts
> the field on the wire (older v1 bundles still ship it) but it's ignored
> on the write side.

### Tags

Managed taxonomy. Each tag has a slug (stable cross-environment key), a name, and an optional description. Applied to documents at upload time via the upload zone's Tags picker, or after upload via the doc row's tags modal. Granted to agents on the agent form's Knowledge Access section.

The resolver (`resolveAgentDocumentAccess` in `lib/orchestration/knowledge/resolveAgentDocumentAccess.ts`) maps an agent's `knowledgeAccessMode` to an effective doc set:

- `full` → no filter; all docs.
- `restricted` → (docs explicitly granted) ∪ (docs carrying any granted tag) ∪ (system-scoped seed docs) ∪ (docs/tags from any registered **access contributor** — see below).

**Access-contributor seam (fork extension).** In the `restricted` branch only, the resolver also unions in documents/tags from any contributor a fork registers via `registerAgentAccessContributor(key, contributor)` — filled from the fork-owned `lib/app/knowledge-access-contributors.ts` scaffold (mirrors `registerContextContributor`). A contributor `(agentId) => Promise<{ documentIds?, tagIds? }>` lets a layer widen a restricted agent's set from a relationship it owns (module membership, team ACL, per-tenant grant), **composed live** rather than materialised onto the per-agent pivot (`AiAgentKnowledgeDocument` is `@@id([agentId, documentId])` with no provenance column, so a derived grant and an operator grant would be the same row — copy-down is clobber-or-leak). Guarantees: contributors run **after** the `full` short-circuit so they can only **widen**, never narrow, and never touch a `full` agent; a contributor that rejects _or_ throws synchronously is logged and ignored (the resolver stays always-safe-to-call); a throwing **init** is logged and rolled back to the pre-init registry, since contributors only ever widen and a partial apply would hand an agent documents nobody granted it (see [Fork Init Seams](../architecture/fork-init-seams.md)); an **empty registry is byte-for-byte the stock behaviour**. Contributed `tagIds` join the existing tag→doc expansion. The composed set is cached like any other decision (60 s TTL), so a subsystem whose contributor data changes must call `invalidateAgentAccess(agentId)` for the affected agents — the same invalidation contract direct grants already follow. Reference: Daybreak composes a module's owned knowledge scope for every agent bound to the module.

Tags have no required semantic meaning — they're labels. "Internal", "HR-confidential", "Onboarding" are all valid. Operators can create tags inline from the upload zone (type a non-matching name → "Create '…'" row).

**Built-in `agentic-design-patterns` tag.** The patterns document carries a managed tag with slug `agentic-design-patterns`. Writing the first copy of the document creates the tag (tags are global; the document↔tag link is the org's). The `pattern-advisor` and `quiz-master` platform agents declare the tag and run in `restricted` mode. Both are install-only, so the platform-agent reconcile writes the copy and grants the tag in the install org, copy first, so the grant lands on the same run (see [platform agents](./platform-agents.md#the-patterns-knowledge)).

**Tag deletion safety.** When a tag is granted to one or more agents, `DELETE /knowledge/tags/:id` returns 409 unconditionally and includes the agents in `details.agents` — `?force=true` does not bypass this guard. Tags are global config, so grants and document links are counted in every org (§107 t-731, `knowledgeTagUsage`): `details.agents` names only the caller's org's agents, and `details.otherOrgAgentCount` counts the rest. The operator must remove the grant from each agent first. Tag deletion only force-deletes through when the tag is only linked to documents (where strip-on-delete is safe). That strips the tag from every org's documents, so the documents-only 409 says how many are another org's (`details.otherOrgDocumentCount`, and in the message) before the operator forces it. The tag list's `documentCount` / `agentCount` count every org too (`knowledgeTagCounts`), so "unused" means unused by any org. `GET /knowledge/tags/:id` lists only the caller's org's documents and agents, with every org's counts and the other orgs' share (`otherOrgDocumentCount`, `otherOrgAgentCount`) alongside.

### Indexed Keywords

Per-chunk BM25 hints. Lives in `chunk.keywords` as a comma-separated string. Postgres maintains a generated `searchVector` column = `to_tsvector('english', content || ' ' || keywords)` indexed with a GIN index, used by the hybrid-search path (`search.ts:runHybridSearch`). The blended score is `vectorWeight × vector_score + bm25Weight × keyword_score`.

**Important: BM25 indexes the content even when keywords is NULL.** Keywords are a precision dial, not the primary lexical signal. Most uploads have NULL keywords and search still works.

Two sources today:

1. **Markdown metadata comments** — `<!-- metadata: keywords="retry,backoff,timeout" -->` anywhere in a markdown doc. The chunker (`chunker.ts:parseMetadataComments`) reads these. **Only markdown is parsed this way** — DOCX, PDF, EPUB, and CSV uploads do not pick up metadata comments.
2. **Enrich Keywords admin action** — `POST /knowledge/documents/:id/enrich-keywords` (see `lib/orchestration/knowledge/keyword-enricher.ts`). Runs an LLM over each chunk and writes 3–8 keyword phrases. Surfaced as a per-row button on the Manage tab. Costs are logged via `cost-tracker.ts`.

On the Manage tab, the per-row **Enrich keywords** action (between Rechunk and Delete) opens the `DocumentKeywordsModal` showing the current per-chunk keywords for that document and offers an Enrich / Re-enrich button.

## Module Layout

| File                  | Exports                                                                                                                                                                    | Purpose                                                                                                                                                                                           |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `document-manager.ts` | `uploadDocument`, `uploadDocumentFromBuffer`, `previewDocument`, `confirmPreview`, `deleteDocument`, `rechunkDocument`, `listDocuments`, `getOrCreateDefaultKnowledgeBase` | Full document lifecycle: upload, preview, confirm, delete, rechunk, list. `getOrCreateDefaultKnowledgeBase()` is the runtime self-heal helper every upload path calls before creating a document. |
| `search.ts`           | `searchKnowledge`, `getPatternDetail`, `listPatterns`                                                                                                                      | Vector + keyword search; single-pattern lookup; pattern list for explorer                                                                                                                         |
| `seeder.ts`           | `materialisePatternsKnowledge`, `loadPatternsChunks`, `seedChunks`, `embedChunks`                                                                                          | The calling org's copy of the "Agentic Design Patterns" doc, idempotent by slug; embedding backfill for the calling org                                                                           |
| `chunker.ts`          | `chunkMarkdownDocument(content, name, documentId?) → Promise<Chunk[]>`, `chunkCsvDocument`, `parseMetadataComments`                                                        | Markdown / DOCX / EPUB / confirmed-PDF → chunks. **Async** because generic sections route through the semantic chunker (see below)                                                                |
| `semantic-chunker.ts` | `chunkBySemanticBreakpoints(text, options?)`, `splitSentences(text)`                                                                                                       | Embedding-similarity splitter for generic prose. Called by `chunker.ts` when a section has no explicit headings                                                                                   |
| `embedder.ts`         | `embedText`, `embedBatch`                                                                                                                                                  | Generates embeddings for text and chunk batches                                                                                                                                                   |
| `url-fetcher.ts`      | `fetchDocumentFromUrl`                                                                                                                                                     | Fetches documents from URLs with SSRF protection and size limits                                                                                                                                  |
| `parsers/`            | `parseDocument`, `requiresPreview`                                                                                                                                         | Multi-format parsing: TXT, EPUB, DOCX, PDF (see [document-ingestion.md](./document-ingestion.md))                                                                                                 |

## Quick Start

```typescript
import {
  uploadDocument,
  uploadDocumentFromBuffer,
  previewDocument,
  confirmPreview,
} from '@/lib/orchestration/knowledge/document-manager';
import { searchKnowledge, getPatternDetail } from '@/lib/orchestration/knowledge/search';
import { seedChunks } from '@/lib/orchestration/knowledge/seeder';

// Upload text content (admin flow — content is a string)
const doc = await uploadDocument(markdownContent, 'react-patterns.md', userId);

// To scope agent access, apply tags via the upload zone or the doc tags
// modal and grant them on the agent form. See "Tags and Indexed Keywords"
// above.

// Upload binary (EPUB/DOCX) — parsed then chunked automatically
const doc3 = await uploadDocumentFromBuffer(epubBuffer, 'book.epub', userId);

// Upload PDF (requires preview → confirm flow)
const preview = await previewDocument(pdfBuffer, 'report.pdf', userId);
// Admin reviews preview.extractedText, optionally corrects it, then:
const confirmed = await confirmPreview(preview.document.id, userId, correctedText);

// Vector search
const results = await searchKnowledge(
  'chain of thought reasoning',
  { chunkType: 'pattern_overview' },
  10
);

// Single pattern lookup
const pattern = await getPatternDetail(3);

// Seed the calling org's copy (idempotent — see below)
await seedChunks('prisma/seeds/data/chunks/chunks.json');
```

## Document Lifecycle

`AiKnowledgeDocument.status` moves through five states:

```
pending → processing → ready
              ↘ failed
    ↘ pending_review → (confirm) → processing → ready
                                        ↘ failed
```

| Status           | Meaning                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------ |
| `pending`        | Row created, chunking not yet started. Rare — most uploads transition out of this state synchronously. |
| `pending_review` | PDF uploaded — extracted text needs admin review/correction before chunking proceeds.                  |
| `processing`     | Chunker is running. `rechunk` is blocked in this state (409 `ConflictError` from the admin route).     |
| `ready`          | All chunks and embeddings are persisted. Searchable.                                                   |
| `failed`         | Chunking or embedding threw. The document row stays in place for inspection / retry via rechunk.       |

### Cross-environment export key (`slug`)

`AiKnowledgeDocument.slug` is unique per org (`@@unique([orgId, slug])`, §107
t-708) — the stable cross-environment key that lets agent→document grants round-trip through agent export/import and
the full backup/restore (the same role `KnowledgeTag.slug` plays for tags). It is
**deterministic**: `slugify(name) + '-' + first8(fileHash)` (built by
`buildDocumentSlugBase` in `lib/orchestration/knowledge/document-slug.ts`). Same
display name + same content ⇒ same slug in any environment, so a document
re-ingested into a target environment reconnects its grants automatically. The
upload paths use `generateUniqueDocumentSlug`, which searches within the org the
caller runs in and appends `-2`, `-3`, … on the rare collision (a stale non-`ready`
row already holding the base slug); the seeded
patterns document derives its slug from the committed-content `fileHash`, so it is
identical across environments by construction. See `.context/orchestration/backup.md`
for the import reconnection (fail-clear in the agent bundle, warn-skip in backup).

## Upload

The upload route (`POST /knowledge/documents`) supports multiple formats with format-specific processing pipelines. See [document-ingestion.md](./document-ingestion.md) for full parser details.

**Supported formats:**

| Format | Extensions                 | Pipeline                                 | Max Size |
| ------ | -------------------------- | ---------------------------------------- | -------- |
| Text   | `.md`, `.markdown`, `.txt` | Read as string → chunk → embed → store   | 50 MB    |
| EPUB   | `.epub`                    | Parse → chunk → embed → store            | 50 MB    |
| DOCX   | `.docx`                    | Parse → chunk → embed → store            | 50 MB    |
| PDF    | `.pdf`                     | Parse → preview → admin confirms → chunk | 50 MB    |

**Optional fields** the upload zone sends with the multipart body:

- `name` — overrides the filename-derived display name. Stored as `AiKnowledgeDocument.name`.
- `tagIds[]` — repeated form field; each id is applied to the new document via the `AiKnowledgeDocumentTag` join table. The upload zone's tag picker supports inline-create when an operator types a non-matching name.

**Route details:**

- **Multipart only** (`multipart/form-data`), `file` field + optional `name`, `tagIds[]`
- **50 MB max** (`MAX_UPLOAD_BYTES` in the route)
- **Extension whitelist**: `.md`, `.markdown`, `.txt`, `.epub`, `.docx`, `.pdf`
- MIME type is advisory — the extension is the source of truth
- Text formats also have line-count (100k) and line-length (10k chars) guards
- Returns the created document at 201 with the standard response envelope
- PDFs return a preview object with `requiresConfirmation: true` instead

Knowledge documents are **not per-user scoped**. `uploadedBy` is stored for audit, but GET / DELETE / rechunk work on any document regardless of which admin created it.

## Chunking Strategy

`chunkMarkdownDocument()` routes work by the structure of the input:

| Section shape                                     | Path                             | What happens                                                                                                                                                                                                                   |
| ------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `## N. Pattern Name` (seeded design-patterns doc) | `chunkPatternSection`            | Split on `###` subheadings; the author's heading layout is authoritative. Each subsection becomes one chunk, sized to land in the 50–800 token range.                                                                          |
| Generic with `## ` / `### ` headings              | `chunkGenericSection` structural | Split on `###` subheadings; size-normalise via the tier fallback (paragraphs → lines → sentences → char-window). Author's headings drive the boundaries.                                                                       |
| Generic without subheadings                       | `chunkGenericSection` semantic   | Route through `chunkBySemanticBreakpoints()` from `semantic-chunker.ts`. Every sentence is embedded, adjacent-sentence cosine distances are computed, and chunk boundaries land at the 75th-percentile-largest distance jumps. |

**Why two paths.** When an author has typed `## Section A`, that's an explicit semantic boundary — better than any embedding heuristic. When the content is unstructured (PDF text, raw transcripts, prose-only markdown) the embedding-based splitter avoids mid-sentence cuts that the structural tier fallback can produce.

**Semantic chunker details:**

- One embedding call per sentence via `embedBatch` — uses the configured embedding provider (same one used for chunk-storage embeddings; see `embedder.ts`).
- `breakpointPercentile` defaults to **75** (matches LangChain's `SemanticChunker`). Higher = fewer breakpoints / larger chunks.
- Size guardrails (`minTokens=50` / `maxTokens=800`) merge tiny groups into neighbours and sub-split oversized topic groups.
- Falls back to the structural splitter when the embedder throws, when there are fewer than 4 sentences, or when sentence segmentation produces nothing. Semantic chunking is a quality upgrade, never a hard dependency — a document never fails to ingest because the embedder is unreachable.
- Sentence segmentation is regex-based with a small abbreviation guard (`Inc.`, `e.g.`, `etc.`, …) so "Acme Inc. is a corporation" stays one sentence.

**Default `chunkType`** for generic content is `'text'` — not `'pattern_section'`, which is reserved for the seeded design-patterns doc and any document the author marked up with the pattern heading convention. Heading-driven labels still apply when the heading text matches: `glossary`, `composition_recipe`, `selection_guide`, `cost_reference`, `context_engineering`, `emerging_concepts`, `ecosystem`, `pattern_overview`.

**Section titles** for generic content without headings are derived from the chunk's first sentence (≤80 chars). Authored headings take precedence when present.

## In-document metadata comments

Markdown authors can embed per-section keyword hints anywhere in a document using HTML comments:

```markdown
<!-- metadata: keywords="pricing,discounts,negotiation" -->

## Section heading

Content here inherits the metadata above…
```

`parseMetadataComments(content)` (exported from `chunker.ts`) extracts these into a `Record<string, string>`. The only key the chunker reads today is `keywords`; comma-separated values, optionally double-quoted when the value itself contains commas.

**Only markdown.** DOCX, PDF, EPUB, and CSV uploads do not pick up metadata comments — their parser pipelines go directly to chunking without the markdown comment-stripping pass. To set keywords on non-markdown uploads, use the **Enrich Keywords** admin action (below).

## Enriching keywords post-upload

`POST /knowledge/documents/:id/enrich-keywords` runs an LLM over each chunk of a document and writes 3–8 keyword phrases into `chunk.keywords`. Implemented in `lib/orchestration/knowledge/keyword-enricher.ts`. Surfaced as a per-row button on the Manage tab between Rechunk and Delete. Use it when an uploaded doc isn't ranking for queries whose vocabulary differs from the literal content (e.g., content says "exponential backoff after request failure" but operators ask about "retry policy" or "circuit breaker").

Cost is logged via `cost-tracker.ts` under operation `knowledge.enrich_keywords` and shows up in the admin Costs view. The LLM call uses the configured `chat` default model (`getDefaultModelForTask('chat')`); operators can switch to a cheap utility model by editing `AiOrchestrationSettings.defaultModels.chat`.

Because Sunrise — not an operator — picks that model, the provider it resolves
to is checked against the [provider-eligibility seam](./llm-providers.md#per-path-coverage)
before anything is read or sent. If a fork's rule bars it, the run is refused
with `ProviderNotPermittedError` and the route answers **403** / code
`provider_not_permitted`, naming the model and provider. The check runs before
the chunk read, so a refusal means no chunk of the document reached the barred
provider and there is no partial-success state to reconcile. On a default
single-tenant install no rule is registered and nothing changes.

## Search

`searchKnowledge(query, filters?, limit?, threshold?)` ranks knowledge-base chunks via pgvector cosine distance, with two modes selected by `searchConfig.hybridEnabled` on the orchestration settings singleton. Filters support `chunkType`, `patternNumber`, `section`, `documentId`, and `scope` (see `knowledgeSearchSchema` in `lib/validations/orchestration.ts` for the full enum).

Results are ranked chunks with their parent document metadata — the admin search route (`POST /knowledge/search`) surfaces this directly. POST (not GET) because the filter payload can contain arbitrary text and we don't want query bodies in URL logs.

### When the agent searches (retrieval policy)

Knowledge search reaches the LLM as a **tool it chooses to call** (`search_knowledge_base`), so by default the model decides per turn whether to retrieve. The tool's description — read at runtime from `AiCapability.functionDefinition` (seeded by `prisma/seeds/005-pattern-advisor.ts`), **not** the code constant in `lib/orchestration/capabilities/built-in/search-knowledge.ts` — is the main lever on that decision; keep the two in sync.

Per-agent `AiAgent.knowledgeRetrievalMode` lets an operator force retrieval instead of relying on the model:

- `model` (default) — the LLM decides; unchanged behaviour.
- `first_turn` — force a search on the first user turn of a conversation, then let the model decide.
- `every_turn` — force a search before answering every user turn.
- `keywords` — force a search when the user message matches any term in `AiAgent.knowledgeTriggerKeywords` (whole-word, case-insensitive).

Enforcement is in `lib/orchestration/chat/streaming-handler.ts`: when the policy fires it sets `toolChoice: { name: 'search_knowledge_base' }` on the **first LLM iteration of the turn only** — later tool-result iterations are never pinned, so the model answers freely once it has results (no force-search loop). It is a no-op unless the agent has the `search_knowledge_base` capability enabled. Configured on the agent form's Instructions tab → **Knowledge retrieval**.

### Vector-only mode (default)

Cosine distance via pgvector's `<=>` operator with a small additive **keyword boost** for chunks whose `keywords` (-0.05) or `content` (-0.02) match `plainto_tsquery(query)`. The boost magnitude is admin-tunable via `searchConfig.keywordBoostWeight`. Result rows include a single `similarity` score.

### Hybrid mode (BM25-flavoured + vector)

Opt-in via `searchConfig.hybridEnabled = true` on `AiOrchestrationSettings`. Designed for domain-specific terminology where exact-term recall matters — legal ("Section 21 notice"), regulatory ("ELM Countryside Stewardship"), financial ("affordability stress test at 3% above SVR"), medical, trade. Vector embeddings systematically miss these; BM25-style lexical scoring catches them.

Ranking formula:

```
vector_score   = max(0, 1 - cosine_distance)
keyword_score  = ts_rank_cd(searchVector, plainto_tsquery('english', q), 32)
final_score    = vectorWeight × vector_score + bm25Weight × keyword_score
```

Results are ordered by `final_score DESC`. The cosine-distance threshold continues to gate candidates so the semantic recall floor is preserved across both modes.

`ts_rank_cd` is PostgreSQL's cover-density ranker — a **BM25 proxy**, not true BM25. True BM25 in pure SQL needs corpus-level avgdl + per-term IDF computed at query time, which is fragile, slow, and pulls in extension territory (`pg_search`, `paradedb`) that would be infrastructure churn we don't need at current corpus sizes. Normalisation mode `32` (`rank/(rank+1)`) bounds output to `[0, 1)` so the blend formula is well-scaled.

When hybrid is enabled, result rows include three additional fields — `vectorScore`, `keywordScore`, `finalScore` — which the Explore tab renders as a three-segment score breakdown. The legacy `keywordBoostWeight` is intentionally **ignored** in hybrid mode; tune `bm25Weight` instead.

#### Storage: the `searchVector` column

The hybrid path queries an indexed tsvector column on `ai_knowledge_chunk`:

```sql
ALTER TABLE ai_knowledge_chunk
  ADD COLUMN "searchVector" tsvector
  GENERATED ALWAYS AS (
    to_tsvector('english', coalesce(content, '') || ' ' || coalesce(keywords, ''))
  ) STORED;
CREATE INDEX idx_ai_knowledge_chunk_search_vector
  ON ai_knowledge_chunk USING GIN ("searchVector");
```

Postgres auto-populates the column on `INSERT`/`UPDATE` — application code (chunker, embedder, document-manager) is **not** changed. The column is declared as `Unsupported("tsvector")` in the Prisma schema since Prisma can't model `GENERATED` columns; the migration owns the SQL.

### Smoke testing

`scripts/smoke/knowledge-hybrid-search.ts` (`npm run smoke:hybrid-search`) seeds three scoped chunks, runs both SQL branches against real Postgres, and asserts `ts_rank_cd` returns a non-zero score for an exact-term query. Use this when touching `search.ts` or the `searchVector` migration.

`getPatternDetail(patternNumber)` is a specialized lookup that returns all chunks tagged with a given pattern number in source order — used by the admin `GET /knowledge/patterns/:number` route and by the `buildContext` path in the streaming chat handler. Returns 404 (via `NotFoundError` in the route) when no chunks exist.

## Rechunking

`rechunkDocument(id)` deletes the current chunks, re-runs the chunker + embedder, and writes fresh rows. Use it after:

- Improving `chunker.ts` (e.g. better markdown heading detection, new chunk type classification)
- Fixing a chunk classification bug for a specific document
- Changing the embedding model (future — currently fixed)

The admin route guards against double-rechunk: if the document is currently `status === 'processing'` it returns 409 `ConflictError` rather than racing.

## Seeder

`materialisePatternsKnowledge(chunks, { db?, log? })` writes the calling org's copy of the "Agentic Design Patterns" reference that the built-in `get_pattern_detail` and `search_knowledge_base` capabilities rely on. A copy belongs to one org (§116 t-726); in core only the install org gets one (t-733):

- **Into the org's own default knowledge base**, resolved by `getOrCreateDefaultKnowledgeBase()` in the caller's scope. Document, chunks and tag link are one transaction, so a failure leaves no partial copy.
- **Idempotent by slug.** The document's slug is `agentic-design-patterns-<first 8 of the content hash>`, the org's key for it. An org that holds this version is not written (`'present'`). Don't wrap calls in existence checks — that's the seeder's job.
- **An earlier version is left in place** (`'outdated'`, with a warning), found by its `scope: 'system'` whatever an admin renamed it to. So is a copy whose re-chunk failed: it still holds its embedded chunks. Replacing either would drop the org's embeddings, and the seeder has never refreshed a copy.
- **A run that loses the race to write the copy** (the document's per-org slug key) reports `'present'`. Any other failure is thrown.
- **Chunk keys are fixed** (`getting_started-main`), which is why `AiKnowledgeChunk.chunkKey` is unique per org, not globally.

Its callers:

- **The platform-agent reconcile**, for an org one of whose agents declares the patterns tag (the install org, in core), from the bundled chunk file (`loadPatternsChunks()`, a module import rather than a file read, so the app's bundle always carries it).
- **`seedChunks(chunksJsonPath)`**, which reads and validates a chunks file and runs it for the org the caller is in: the `007-knowledge-chunks` seed unit (the install org) and `POST /knowledge/seed` (the admin's org, which is the **Load Agentic Design Patterns** button). It records `lastSeededAt` when it wrote a copy. The route resolves the file via `path.join(process.cwd(), 'prisma/seeds/data/chunks/chunks.json')` and returns `{ seeded: true }`.

`PATTERNS_DOCUMENT_SLUG` in `patterns-knowledge.ts` is the slug the committed `chunks.json` produces. It is part of the platform-agent registry's digest, and a test recomputes it from the file, so editing the file fails that test until the constant follows.

## Embedding backfill

Chunks are written with `embedding: NULL` by the knowledge seeder, which never embeds (embedding needs a provider and costs money). A document **upload** with no usable embedding provider does not do this: it fails, and the document records the resolver's error. Two admin endpoints close that loop without rechunking.

| Route                                                    | Method | Purpose                                                                                                                   |
| -------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------- |
| `/api/v1/admin/orchestration/knowledge/embed`            | `POST` | Backfill: finds the org's chunks where `embedding IS NULL` and embeds them                                                |
| `/api/v1/admin/orchestration/knowledge/embedding-status` | `GET`  | Polling snapshot: `{ total, embedded, pending, hasActiveProvider, providerState, providerIsLocal, providerSetupMessage }` |

**Implementation:** `embedChunks()` in `seeder.ts` is the shared primitive. It embeds the calling org's chunks only: at `multi` the chokepoint runs its raw SQL under the org's `app.current_org`, so the policies hide every other org's rows. `npm run db:seed:embeddings` runs it as the install org. The seeders never call it: embedding needs a provider and costs money. Both routes rate-limit via `adminLimiter`. The `hasActiveProvider` flag on the status endpoint is `true` when `resolveProvider()` actually resolves — `resolveEmbeddingAvailability()` in `embedder.ts` — so the admin UI can disable the "Generate Embeddings" button until embedding can genuinely run. It used to mean "an active `AiProviderConfig` row exists **or** `OPENAI_API_KEY` is set", which was the same thing until the chain started consulting the eligibility rule (see **Provider resolution** below); on a fork whose rule refuses every arm, the old check enabled the button for a run that could not succeed. A transient database error is not an answer of "no" either: it reports `providerState: 'unknown'` and still returns the chunk counts, because 500ing loses the counts and the client falls back to the same misleading "add a provider" banner. `providerIsLocal` says whether the provider that resolves is marked local (`null` when none does), from `resolveEmbeddingStatus()`; `?providerOnly=true` returns just the three provider fields, without the counts. The LLM privacy settings page reads it that way and warns on it (§127, [LLM Privacy Layer](../privacy/llm-privacy-layer.md#embeddings)).

**Provider resolution.** `resolveProvider()` in `embedder.ts` first checks `AiOrchestrationSettings.activeEmbeddingModelId` via `resolveActiveEmbeddingConfig()`; an operator-picked model wins, with model id + dim + `schemaCompatible` flag coming from the `AiProviderModel` row and the provider slug from the matching `AiProviderConfig`. When no model is picked (or the picked row fails the validity gates), it falls back to the legacy priority chain: (1) Voyage AI; (2) OpenAI-compatible with a `baseUrl`, not marked local. The fallback always reports 1536-dim. A local provider is used only through a picked model (t-1011).

**The embedder chooses; the provider manager calls** (t-740). Having chosen, it calls `getProvider(slug).embedMany(…)`, so the key, the SSRF check and redirect refusal come from the provider manager and the call is counted by the in-flight Proxy like chat. A provider without `embedMany` (Anthropic) fails with `embedding_unsupported`. **There is no bare-`OPENAI_API_KEY` arm any more:** it sent documents to OpenAI with no provider row an admin could see. With the key set and no usable row, the embedder logs a `warn` and `NoProviderConfiguredError` says the key alone no longer enables embeddings; adding OpenAI from the Providers page (which detects the key) fixes it, and the OpenAI-compatible arm then produces the same model and width, so nothing needs re-embedding.

**Every arm of that chain is filtered by the provider-eligibility seam** (`source: 'primary'`, `task: 'embeddings'`); the operator's pin at the top is not, on the same "we do not reroute a recorded decision" line the rest of the tree draws. A refused arm is skipped and the next is tried. If every arm is refused, `resolveProvider` throws `NoEligibleProviderError`, deliberately distinct from the `NoProviderConfiguredError` thrown when nothing is set up — one sends an operator to the rule, the other to the setup wizard, and `resolveEmbeddingAvailability()` carries that distinction out to the API as `providerState` so the admin banner prints the matching remedy. The arm that wins is logged at `debug` (per-call provenance); the pin drop-through that moved an install onto this chain is logged at `warn` by `resolveActiveEmbeddingConfig`, which is both where it happens and visible at production default level. See [llm-providers.md → Per-path coverage](./llm-providers.md#per-path-coverage). See "Active embedding model" at the top of this doc for the switching workflow.

**Idempotency:** `/embed` only touches chunks with `NULL` embeddings, so it is safe to call repeatedly. A completed run is a cheap no-op.

**UI pairing:** See [Knowledge Base UI — Seed & Embed](../admin/orchestration-knowledge-ui.md#seed--embed-two-step-flow) for the two-step "Load patterns → Generate embeddings" flow that consumes these endpoints.

## Per-document agent access

Two surfaces expose which agents can search which document — kept in sync so an operator can audit the access set from either direction:

- **`agentCount` field on `GET /knowledge/documents`** — server-aggregated count of active agents that resolve to access for each row, computed via a single raw-SQL `UNION` over the four access paths (full-mode agents, restricted + direct grant, restricted + shared-tag grant, restricted + `scope = 'system'`). Powers the admin documents table's `Uses` column.
- **`GET /knowledge/documents/:id/agents`** — returns the full list of those agents with the path(s) granting access (`{ kind: 'full' | 'direct' | 'tag' | 'system' }`, plus `tagId`/`tagName`/`tagSlug` on tag paths). Sorted alphabetically by agent name. One agent can appear with multiple paths so the operator can spot redundant grants.

Both surfaces mirror the runtime resolver in `lib/orchestration/knowledge/resolveAgentDocumentAccess.ts` and exclude inactive / soft-deleted agents. The list-endpoint count and the per-document modal results must always agree — both share the same access-path semantics.

## Anti-Patterns

**Don't** bypass `documentManager` for uploads — it owns the chunk/embedding write ordering. Direct `prisma.aiKnowledgeDocument.create` skips the chunker entirely and leaves an unsearchable document.

**Don't** add a "knowledge scope" check to the admin routes. Knowledge is a global asset by design — adding per-user scoping would fork the admin and runtime capability code paths.

**Don't** rely on `file.type` (the MIME header) for security — browsers frequently omit it for `.md` files. The extension check is the load-bearing validation.

**Don't** import from `next/*` inside `lib/orchestration/knowledge/` — keep it platform-agnostic. HTTP wrapping lives in `app/api/v1/admin/orchestration/knowledge/*`.

**Don't** pick a model whose width has no index without adding one ([recipe](#adding-an-index-for-another-width)). Search refuses it (`EmbeddingWidthNotIndexedError`); that is the intended fail-fast path, not a bug.

**Don't** write a vector without its `embeddingDimension`. The CHECK refuses the row, and search could not find it.

**Don't** run `npm run db:reset` to "fix" a width problem — it wipes users, sessions, settings, providers, and every other table. `npm run embeddings:reset` is narrowly scoped to the three embedding/chunk/document tables.

## Forks with their own vector table

The platform knowledge base is a **global** asset, and per-user scoping inside it
is an anti-pattern (above). A fork that needs user-scoped embeddings therefore
adds its own `vector(...)` table — that is the intended path, not a workaround.

It inherits the dimension trap with it when its column is `vector(N)`: `pgvector`
fixes dimension at the column level, so an operator changing the active
embedding model without re-embedding breaks every query against that table with
a cast error, after paying for the embedding round trip. (Core's own tables
no longer have the trap: see [Embedding widths and their indexes](#embedding-widths-and-their-indexes).
A fork table can follow the same shape, and filter by model as core does.) The cause (a settings change, possibly weeks earlier) is
far from the symptom, which is what makes it expensive rather than merely broken.

Use `assertStoredVectorDimensions()` from
`lib/orchestration/knowledge/embedding-dimensions.ts` — the width guard the
knowledge corpus used before its columns held any width, with the storage
passed in as two closures:

```typescript
import { assertStoredVectorDimensions } from '@/lib/orchestration/knowledge/embedding-dimensions';

await assertStoredVectorDimensions({
  label: 'note',
  remediation: 'Run `npm run app:reindex` to re-embed.',
  groupByDimension: async () => {
    const rows = await prisma.appNote.groupBy({
      by: ['embeddingDimension'],
      where: { embeddingDimension: { not: null } },
      _count: { _all: true },
    });
    return rows.map((r) => ({ dimension: r.embeddingDimension, count: r._count._all }));
  },
  exemplarModel: async (dimension) =>
    (
      await prisma.appNote.findFirst({
        where: { embeddingDimension: dimension },
        select: { embeddingModel: true },
      })
    )?.embeddingModel ?? null,
});
```

Two things to get right:

- **Call it before you embed the query**, not after. The point is to fail
  without paying for the round trip — that is what the knowledge path does.
- **Exclude rows with no recorded dimension** in `groupByDimension`. They
  predate dimension tracking and cannot be proven to mismatch; counting them
  raises a false alarm. Anything that does reach the guard with a null
  dimension is treated as a mismatch, deliberately.

The closures keep the guard free of Prisma-delegate typing and work for a table
that is not a Prisma model at all.

## Related Documentation

- [Document Ingestion Pipeline](./document-ingestion.md) — multi-format parser architecture, PDF preview flow
- [Admin API — Knowledge Base](./admin-api.md) — HTTP surface for all routes
- [Capabilities](./capabilities.md) — `search_knowledge_base` and `get_pattern_detail` built-in tools that consume this layer
- [Streaming Chat](./chat.md) — `buildContext` uses `getPatternDetail` for locked-context injection
- [Knowledge Base UI](../admin/orchestration-knowledge-ui.md) — admin interface documentation
- `prisma/schema/` — `AiKnowledgeBase`, `AiKnowledgeDocument`, `AiKnowledgeChunk`, `AiMessageEmbedding` models
- `scripts/embeddings-reset.ts` — narrowly-scoped reset script invoked by `npm run embeddings:reset` (empties; resizes nothing)
- `scripts/smoke/embedding-widths.ts` — `npm run smoke:embedding-widths`: four models, three widths, the model filter, the refusal and each index's `EXPLAIN` on a real database
- `lib/validations/orchestration.ts` — `knowledgeSearchSchema`, `listDocumentsQuerySchema`, `confirmDocumentPreviewSchema`
