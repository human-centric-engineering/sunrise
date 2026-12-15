# Embedding model switch

Changing the install's embedding model without emptying search (§132). This page covers what is built so far: **start, re-embedding beside the old vectors, ready, cancel** (t-1252). The cut-over that moves search to the new model (t-1253) and the settings-page card (t-1254) build on it. The binding design is the Hub document `embedding-model-switch-agreed-design`.

Implemented in `lib/orchestration/knowledge/embedding-switch/`. Platform-agnostic: no `next/*` imports.

## What it does

1. **Start.** A platform admin at the install org picks an active embedding model. The switch records who started it, from which model, to which, and the estimate, and one progress row per org that holds chunks. Refused while a switch is running (409), and for a model that is not an active embedding model, is the model in use, or has a width no search index serves (422, each with its own code and words).
2. **Re-embedding.** The `embeddingSwitch` platform job embeds every chunk of every org with the new model and writes the vector to a **side table** beside the chunk, never over it. Search keeps reading the chunk's own vector, so it answers exactly as before.
3. **Ready.** When every active org (and the documents of no org) is finished or has only failed documents left, the switch is `ready`. The job keeps embedding chunks added after that.
4. **Cancel.** Before the cut-over only. Marks the switch cancelled, then removes every side vector in a statement of its own; search never noticed. The progress rows and failures stay, as the record of what was spent.

States: `embedding` → `ready` → `switching` → `done`, or `embedding` | `ready` → `cancelled`. One switch at a time for the install.

**Messages are not re-embedded by the switch** (ruling 4): the message backfill re-embeds them after the cut-over.

## Core and app

| Core owns                                                   | An app changes                                                                                         |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| The run, its per-org progress, its failures, the side table | **Who pays**: `whoPaysForEmbeddingSwitch()` in `lib/orchestration/knowledge/embedding-switch/payer.ts` |
| The `embeddingSwitch` job, its batch size and retries       | A width core has no index for: one migration, by the recipe in [`knowledge.md`](./knowledge.md)        |
| The four endpoints and the `Run` shape                      | A vector table of its own: not yet joined to the switch (see "Not built")                              |

### Who pays

`whoPaysForEmbeddingSwitch({ orgId, switchId, toModelId })` answers `'operator'` or `'org'`, asked once per org per job run. **Core answers `'operator'` for every org** (ruling 2):

- The cost row (`AiCostLog`) is written **with no org**, under the system scope. So `chargeableAtCall()` answers false (no org's prepaid balance is debited, `lib/billing/balance/charge.ts`) and no org's monthly cap sums it (`lib/orchestration/llm/spend-caps.ts`). The global cap still counts it: it is the operator's spend.
- The org is still recorded: on the cost row's metadata (`{ kind: 'embedding_switch', switchId, forOrgId, paidBy }`) and on the org's progress row (`costUsd`, `inputTokens`), which the `Run` answers per org.

An app that wants an org to pay for its own re-embedding changes the function to answer `'org'` for it. The cost row is then written in the org, marked chargeable, debited from its balance and counted against its cap, like any call of its own. In a fork that edit is a divergence-ledger row. The documents of no org are always the operator's.

The embed call itself always runs **as the org** (at `multi`, a vendor call needs one), so the org's approved providers and jurisdictions apply. When the operator pays, the call runs inside `runAsOperatorPaidCall()` (`lib/orchestration/llm/spend-caps.ts`), so the spend gate holds it to the global cap only: an org at its monthly cap, short of prepaid balance or without a price for the model is still re-embedded. When the org pays, its cap and balance hold the call as any of its own. If the org holds its own key for the new model's provider, the call goes out on that key and the vendor bills the org; the cost row records `ownKey`.

## Tables

| Table                              | Model                          | Holds                                                                                                                                                                                                      | `orgId`                      |
| ---------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `ai_embedding_switch`              | `AiEmbeddingSwitch`            | The switch: state, from/to model (`toModelId`, `toProvider` = provider slug, `toDimensions`, `toProviderModelId`), estimate, `startedById` (SetNull), `readyAt`, `switchedAt`, `cancelledAt`, `leaseUntil` | none: shared settings        |
| `ai_embedding_switch_org`          | `AiEmbeddingSwitchOrg`         | One org's progress: `state` (`embedding`/`ready`), documents and chunks done/total, `inputTokens`, `costUsd`                                                                                               | the org; null = no-org group |
| `ai_embedding_switch_failure`      | `AiEmbeddingSwitchFailure`     | A document that failed: `reason`, `tries`, `firstFailedAt`, `lastFailedAt`; unique per (switch, document)                                                                                                  | the document's org           |
| `ai_knowledge_chunk_switch_vector` | `AiKnowledgeChunkSwitchVector` | The side table: keyed `(switchId, chunkId)`; `embedding` (plain `vector`), `embeddingModel`, `embeddingProvider` (provider type, as chunks record it), `embeddingDimension`, `embeddedAt`                  | the chunk's org              |

Every row of the last three cascades with its switch, its org and its chunk or document. A CHECK (`ai_knowledge_chunk_switch_vector_dimension_matches`, drift probe A3d) keeps a side vector's width equal to its recorded width, as the chunk table's does: the cut-over copies `embedding`, `embeddingModel`, `embeddingProvider` and `embeddingDimension` onto the chunk together. There is no vector index on the side table: nothing searches it. Migration `20261216110000_embedding_switch`.

Privacy: the progress and failure rows are in the org export (`embeddingSwitchProgress`, `embeddingSwitchFailures`); the side vectors are excluded as derived data; the switches a person started are in their export as attribution (`embeddingSwitchesStarted`).

## The job

`embeddingSwitch` in `lib/orchestration/maintenance/platform-jobs.ts`, every tick, under the system scope. It calls `runEmbeddingSwitchJob()` (`reembed.ts`):

1. One read for a switch in `embedding` or `ready`. None: done (the cost at rest).
2. Takes the switch's lease (`leaseUntil`, ten minutes) or skips: one runner at a time. The run renews it before each org and releases it only while it is still its own; a run that finds the switch cancelled, or its lease taken over, stops before its next vendor call.
3. `forEachOrg`: each active org in its own scope. Then the documents of no org under the system scope (their embed call runs as the install org at `multi`).
4. Per group: up to 5 failed documents tried again (longest waiting first, at most one call's worth of their chunks between them, so a large document that keeps failing cannot starve the rest; after 3 tries a document backs off, 15 minutes doubling to at most a day, so one that keeps failing at a vendor that bills the failed call costs a few calls a day, not one a minute; a failed document left with nothing to embed loses its record), then chunks with no side vector, **at most 200 per org per run**, embedded per document in calls of 100. Each call's vectors are stored before the next, under a share lock on the switch row, so a cancel waits for a write in flight and a later write stores nothing.
5. A document whose call throws (or answers the wrong width or number of vectors; the call's cost is logged first, as the vendor billed it) is recorded with the reason and left out of the normal batches; once its every chunk has a vector, its record goes. **A fault of the provider fails no document** (`isProviderWide`: a spend cap, a provider that is gone or cannot embed, a refused key, an unreachable or overloaded vendor): the org's group stops, the run is not marked ready on it, and the next run tries the same chunks. A refusal by the org's own approved providers is recorded per document, so the `Run` names it.
6. Each group's counts are refreshed; the switch moves to `ready` when every active org's row and the no-org row are `ready`, and not in a run where any group threw or that stopped early. A suspended org does not hold it.

**Never twice.** A run picks only chunks with no side vector for the switch, and the insert is `ON CONFLICT DO NOTHING`. A run stopped part way leaves the next run the rest. `smoke:embedding-switch` proves it with an embed call that throws after 100 chunks of a 150-chunk document: the next run embeds the 50 left and no text twice.

## The API

All under `app/api/v1/admin/orchestration/embeddings/switch/`, platform admins only, at the install org only: the start and the cancel declare `writesSharedSettings`, and the two reads (the `GET` and the estimate, which name or count every org's documents) ask the same rule in their handler, `assertSwitchReadFromInstallOrg()` in `access.ts`, since a read may not declare a write. Rate-limited by the proxy.

| Method and path                       | Body                     | Answer                                      | Errors                                                                                        |
| ------------------------------------- | ------------------------ | ------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `GET .../embeddings/switch`           | —                        | `{ current, run, candidates }`              | 401, 403                                                                                      |
| `POST .../embeddings/switch/estimate` | `{ modelId, provider? }` | `{ chunks, orgs, estimatedCostUsd, local }` | 400; 422 `MODEL_NOT_ACTIVE`, `MODEL_AMBIGUOUS`, `MODEL_IN_USE`, `EMBEDDING_WIDTH_NOT_INDEXED` |
| `POST .../embeddings/switch`          | `{ modelId, provider? }` | `Run`, 201                                  | 409 `SWITCH_RUNNING`; 422 as estimate, and `NO_CURRENT_MODEL`                                 |
| `POST .../embeddings/switch/cancel`   | —                        | `Run`                                       | 404 `SWITCH_NOT_FOUND`; 409 `SWITCH_NOT_CANCELLABLE` (switching or done)                      |

- `modelId` is the id rows record (`AiProviderModel.modelId`, e.g. `text-embedding-3-small`). `provider` (the provider slug) is needed only when more than one provider offers that id.
- `current` is `{ modelId, provider, dimensions }`: the picked model, or with none picked the model most stored chunks record (then `provider` is the recorded provider type). `null` when neither answers.
- `run` is the latest switch in any state, or `null`.
- `candidates` is every active embedding model: `{ modelId, provider, dimensions, selectable, whyNot }`.
- `estimatedCostUsd` is the new model's list price over the chunks' text (four characters a token); `0` with `local: true` for a local model; **`null` for a model with no list price** (unknown, not free).

`Run`:

```json
{
  "id": "cmxoyvn7z000lls7dowqyhbtp",
  "state": "ready",
  "fromModelId": "text-embedding-3-small",
  "toModelId": "nomic-embed-text",
  "startedAt": "2026-12-15T17:20:01.000Z",
  "startedBy": { "id": "usr_1", "name": "Ada Admin" },
  "chunksDone": 349,
  "chunksTotal": 351,
  "costUsd": 0.316,
  "failedDocuments": 1,
  "orgs": [
    {
      "orgId": "org_b",
      "name": "Bravo Ltd",
      "documentsDone": 1,
      "documentsTotal": 2,
      "state": "ready",
      "costUsd": 0.01,
      "failed": [
        {
          "documentId": "doc_9",
          "name": "Price list.pdf",
          "reason": "poison: the provider refused this text"
        }
      ]
    },
    {
      "orgId": null,
      "name": null,
      "documentsDone": 1,
      "documentsTotal": 1,
      "state": "ready",
      "costUsd": 0,
      "failed": []
    }
  ],
  "switchedAt": null
}
```

The entry with `orgId: null` is the documents of no org. `failedDocuments` counts every org's failures.

**Polling.** The screen reads the one `GET` while a switch runs. It is a handful of indexed reads plus one row per org; every few seconds is safe. The job moves progress once a tick (about a minute), so faster than that shows nothing new.

## The settings endpoint

`PATCH /api/v1/admin/orchestration/settings` refuses a change of the embedding model in use while any chunk or message vector is stored, in any org: 409 `EMBEDDING_SWITCH_REQUIRED`, with `details.field` and `details.switchEndpoint` (`settings-guard.ts`). That is a change of `activeEmbeddingModelId` to another value, or of `defaultModels.embeddings` while nothing is picked (the fallback chain embeds with it). Picking the model already in use is not a change: an install on the fallback chain can pin the model it embeds with. With nothing stored, both change as before.

## For the cut-over (t-1253)

- Add `POST .../switch/cutover` beside the others in `app/api/v1/admin/orchestration/embeddings/switch/cutover/route.ts`, and its logic in this module.
- Per org, in its own transaction: for every side row of the switch, set the chunk's `embedding`, `embeddingModel`, `embeddingProvider`, `embeddingDimension` (and `embeddedAt`) from it; chunks with no side row lose their vector; delete the org's side rows. Then the install's `activeEmbeddingModelId` becomes `toProviderModelId`, and the state `done` with `switchedAt`.
- The job works only in `embedding` and `ready`: set `switching` first and it stops (its writes check the state under a share lock on the switch row).
- `ready` is not undone: a document uploaded after the switch became ready moves its org's row back to `embedding` (and the job embeds it), but the switch stays `ready`. The cut-over's unfinished check (422 without `acceptUnfinished`) must read the org rows, not only the switch's state.

## Not built

- **The cut-over, the removal of old vectors, and the screen**: t-1253 and t-1254.
- **An app's own vector table joining the switch** (the registration seam in the design's "The app's part"): left out of t-1252, with a recorded call asking where it goes. Until then a switch does not re-embed an app's own table.

## See also

- [`knowledge.md`](./knowledge.md) — the vector columns, their per-width indexes, and search by model (t-1251)
- `scripts/smoke/embedding-switch.ts` (`npm run smoke:embedding-switch`) — the whole flow on a real database
