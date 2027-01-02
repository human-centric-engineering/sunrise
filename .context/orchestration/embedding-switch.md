# Embedding model switch

Changing the install's embedding model without emptying search (§132): **start, re-embedding beside the old vectors, ready, cancel** (t-1252), and **the cut-over that moves search to the new model, org by org, and what happens after it** (t-1253). The settings-page card (t-1254) builds on both. The binding design is the Hub document `embedding-model-switch-agreed-design`.

Implemented in `lib/orchestration/knowledge/embedding-switch/`. Platform-agnostic: no `next/*` imports.

## What it does

1. **Start.** A platform admin at the install org picks an active embedding model. The switch records who started it, from which model, to which, and the estimate, and one progress row per org that holds chunks. Refused while a switch is running (409), and for a model that is not an active embedding model, is the model in use, or has a width no search index serves (422, each with its own code and words).
2. **Re-embedding.** The `embeddingSwitch` platform job embeds every chunk of every org with the new model and writes the vector to a **side table** beside the chunk, never over it. Search keeps reading the chunk's own vector, so it answers exactly as before.
3. **Ready.** When every active org (and the documents of no org) is finished or has only failed documents left, the switch is `ready`. The job keeps embedding chunks added after that.
4. **Cancel.** Before the cut-over only. Marks the switch cancelled, then removes every side vector in a statement of its own; search never noticed. The progress rows and failures stay, as the record of what was spent.
5. **Cut-over.** An admin switches (`POST .../switch/cutover`). Org by org, each in one transaction, the new vectors move onto the chunks and the old ones go; then the new model becomes the install's model and the switch is `done`. See [The cut-over](#the-cut-over).
6. **After.** The job embeds, with the new model, the documents the cut-over left without a vector (failed, or switched unfinished). The message backfill removes the old model's message vectors in batches and re-embeds those messages.

States: `embedding` → `ready` → `switching` → `done`, or `embedding` | `ready` → `cancelled`. One switch at a time for the install.

**Messages are not re-embedded before the switch** (ruling 4): after the cut-over, see [After the switch](#after-the-switch).

## Core and app

| Core owns                                                                    | An app changes                                                                                         |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| The run, its per-org progress, its failures, the side table                  | **Who pays**: `whoPaysForEmbeddingSwitch()` in `lib/orchestration/knowledge/embedding-switch/payer.ts` |
| The `embeddingSwitch` job, its batch size and retries                        | A width core has no index for: one migration, by the recipe in [`knowledge.md`](./knowledge.md)        |
| The five endpoints and the `Run` shape                                       | A vector table of its own: not yet joined to the switch (see "Not built")                              |
| The cut-over: its order, one transaction per org, "which model for this org" | Nothing. A fork that edits `cutover.ts` or `model-for-org.ts` carries a divergence-ledger row          |
| The removal of old message vectors (1,000 per org per run) and its condition | Nothing; the message backfill's own rate is core's too                                                 |

**What an app may not do.** Change the active embedding model behind the switch's back: write `activeEmbeddingModelId` or `defaultModels.embeddings` directly (the settings endpoint and the backup import both refuse it while vectors are stored), move vectors onto `ai_knowledge_chunk` itself during a switch, or search chunks without asking `embeddingModelForOrg()` (a search of its own that embeds with the model in use reads nothing for an org already moved during the cut-over). An app's own search over `ai_knowledge_chunk` embeds its query with `embedQueryForOrg(text, await embeddingModelForOrg('knowledge'))` and admits the model the answer names.

### Who pays

`whoPaysForEmbeddingSwitch({ orgId, switchId, toModelId })` answers `'operator'` or `'org'`, asked once per org per job run. **Core answers `'operator'` for every org** (ruling 2):

- The cost row (`AiCostLog`) is written **with no org**, under the system scope. So `chargeableAtCall()` answers false (no org's prepaid balance is debited, `lib/billing/balance/charge.ts`) and no org's monthly cap sums it (`lib/orchestration/llm/spend-caps.ts`). The global cap still counts it: it is the operator's spend.
- The org is still recorded: on the cost row's metadata (`{ kind: 'embedding_switch', switchId, forOrgId, paidBy }`) and on the org's progress row (`costUsd`, `inputTokens`), which the `Run` answers per org.

An app that wants an org to pay for its own re-embedding changes the function to answer `'org'` for it. The cost row is then written in the org, marked chargeable, debited from its balance and counted against its cap, like any call of its own. In a fork that edit is a divergence-ledger row. The documents of no org are always the operator's.

The embed call itself always runs **as the org** (at `multi`, a vendor call needs one), so the org's approved providers and jurisdictions apply. When the operator pays, the call runs inside `runAsOperatorPaidCall()` (`lib/orchestration/llm/spend-caps.ts`), so the spend gate holds it to the global cap only: an org at its monthly cap, short of prepaid balance or without a price for the model is still re-embedded. When the org pays, its cap and balance hold the call as any of its own. If the org holds its own key for the new model's provider, the call goes out on that key and the vendor bills the org; the cost row records `ownKey`.

## Tables

| Table                              | Model                          | Holds                                                                                                                                                                                                                          | `orgId`                      |
| ---------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- |
| `ai_embedding_switch`              | `AiEmbeddingSwitch`            | The switch: state, from/to model (`toModelId`, `toProvider` = provider slug, `toDimensions`, `toProviderModelId`), estimate, `startedById` (SetNull), `readyAt`, `switchedAt`, `cancelledAt`, `leaseUntil`, `unreachableSince` | none: shared settings        |
| `ai_embedding_switch_org`          | `AiEmbeddingSwitchOrg`         | One org's progress: `state` (`embedding`/`ready`), documents and chunks done/total, `inputTokens`, `costUsd`                                                                                                                   | the org; null = no-org group |
| `ai_embedding_switch_failure`      | `AiEmbeddingSwitchFailure`     | A document that failed: `reason`, `tries`, `firstFailedAt`, `lastFailedAt`; unique per (switch, document)                                                                                                                      | the document's org           |
| `ai_knowledge_chunk_switch_vector` | `AiKnowledgeChunkSwitchVector` | The side table: keyed `(switchId, chunkId)`; `embedding` (plain `vector`), `embeddingModel`, `embeddingProvider` (provider type, as chunks record it), `embeddingDimension`, `embeddedAt`                                      | the chunk's org              |

Every row of the last three cascades with its switch, its org and its chunk or document. A CHECK (`ai_knowledge_chunk_switch_vector_dimension_matches`, drift probe A3d) keeps a side vector's width equal to its recorded width, as the chunk table's does: the cut-over copies `embedding`, `embeddingModel`, `embeddingProvider` and `embeddingDimension` onto the chunk together. There is no vector index on the side table: nothing searches it. Migration `20261216110000_embedding_switch`.

Privacy: the progress and failure rows are in the org export (`embeddingSwitchProgress`, `embeddingSwitchFailures`); the side vectors are excluded as derived data; the switches a person started are in their export as attribution (`embeddingSwitchesStarted`).

## The job

`embeddingSwitch` in `lib/orchestration/maintenance/platform-jobs.ts`, every tick, under the system scope. It calls `runEmbeddingSwitchJob()` (`reembed.ts`):

1. One read for a switch in `embedding` or `ready`. None: it resumes a cut-over that stopped and whose lease lapsed, else works for the latest `done` switch that still lists documents (see [After the switch](#after-the-switch)); with neither, done. At rest that is three indexed reads.
2. Takes the switch's lease (`leaseUntil`, ten minutes) or skips: one runner at a time. The run renews it before each org, before each call and while a call waits for its answer (one call can outlast ten minutes), and releases it only while it is still its own; a run that finds the switch cancelled, or its lease taken over, stops before its next vendor call.
3. `forEachOrg`: each active org in its own scope. Then the documents of no org under the system scope (their embed call runs as the install org at `multi`).
4. Per group: up to 5 failed documents tried again (longest waiting first, at most one call's worth of their chunks between them, so a large document that keeps failing cannot starve the rest; after 3 tries a document backs off, 15 minutes doubling to at most a day, so one that keeps failing at a vendor that bills the failed call costs a few calls a day, not one a minute; a failed document left with nothing to embed loses its record), then chunks with no side vector, **at most 200 per org per run**, embedded per document in calls of 100. Each call's vectors are stored before the next, under a share lock on the switch row, so a cancel waits for a write in flight and a later write stores nothing.
5. A document whose call throws (or answers the wrong width or number of vectors; the call's cost is logged first, as the vendor billed it) is recorded with the reason and left out of the normal batches; once its every chunk has a vector, its record goes. **A fault of the provider fails no document** (`provider-fault.ts`, see [When the provider fails](#when-the-provider-fails)): the org's group stops, the run is not marked ready on it, and the next run tries the same chunks. A refusal by the org's own approved providers is recorded per document, so the `Run` names it.
6. Each group's counts are refreshed; the switch moves to `ready` when every active org's row and the no-org row are `ready`, and not in a run where any group threw or that stopped early. A suspended org does not hold it.

**Starting at once.** On an idle install the tick skips itself for up to 30 minutes ([the idle gate](./scheduling.md#the-idle-gate--a-tick-that-does-no-database-work-at-all)). A start, and a cut-over that finished or stopped part way, end that pause (`noteMaintenanceWork()`), so the job runs at the next tick. Nor does the tick pause while another runner holds the switch: if that runner died, a later tick takes over once its lease lapses. The pause is per process: with several instances, one that did not take the request waits out its own.

### When the provider fails

`providerFault()` (`provider-fault.ts`) says whose fault a failed embed call is:

| Fault                                                                                                                                                    | Documents failed | The run                      | Counts as work for the idle gate | The card                |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ---------------------------- | -------------------------------- | ----------------------- |
| `unreachable`: no answer (connection refused, dropped or timed out, a name that does not resolve)                                                        | none             | stops, for every org         | yes, tried again every tick      | says so, and since when |
| `busy`: overloaded, rate limited, a 5xx                                                                                                                  | none             | the org's group stops        | yes                              | nothing                 |
| `needs_person`: a spend cap, a refused key, an account with no credit left (OpenAI's `insufficient_quota`), a provider switched off or that cannot embed | none             | the org's group stops        | no                               | nothing                 |
| none: a bad request, an answer that makes no sense, a refusal by the org's own approvals, and the cases below that turn out to be the document's         | this one         | goes on to the next document | no                               | lists the document      |

**Which faults keep the tick awake, and why** (owner ruling 2027-01-02, t-1285). A provider that does not answer, is overloaded or limits the rate comes back without telling anyone, and an admin is waiting on a switch, so the job keeps trying about once a minute (`waitingForProvider` in its result). The accepted cost: a database that sleeps when idle stays awake for the outage. A spend cap, a refused key and a provider switched off last until a person acts, so the idle pause arms as for anything else; kept awake for those, a database could stay up for weeks. `groupErrors` cannot be the signal: it counts those too, and faults that are ours.

**Read from the error's cause, not from `retriable`.** `toProviderError` marks an error retriable only for an HTTP status, and a host that never answered has none. Chat failover and workflow retries depend on that, so it is unchanged; the switch looks for the system's error code (`ECONNREFUSED`, `ENOTFOUND`, …) down the `cause` chain. An error with no status and no such code is the document's.

A host whose certificate is not accepted still fails documents one by one: its code is not among those read as no answer.

**Why no answer stops the whole run.** Every org embeds with the same provider, and a host that drops packets takes about ten seconds to fail; with many orgs the run would outlast its ten-minute lease. An overloaded or failing answer stops only the org's group.

**When it could be one document's doing, the host is asked.** A host that crashes on a text, or a proxy that cuts off one too large, drops the connection; a text too slow for the model times out; some local hosts answer 500 to one that is too long. Taken as the provider's fault, that document would be tried first on every run and hold the switch up for good; taken as the document's, a host that is down or hangs would fail every one. So after one of these (`mayBeTheDocument`) the job embeds one short text, its cost logged like any call's: if the host answers, the failure is the document's; if not, it is the provider's.

**A host that crashes may still be restarting when it is asked.** So a run that follows one that got no answer asks about the short text first, before it sends a document. Still down, it sends nothing more. Up, the document that then gets no answer is the one that brings it down, and is recorded. An org whose own call is refused on this side (its spend cap, its approved providers) never reached the host, so the next org asks. After the cut-over, where no run is marked as waiting, such a document has a try counted at once and the run stops: it is already listed as unfinished, and the try makes it wait its turn.

**Since when.** `ai_embedding_switch.unreachableSince` (migration `20270102120000_embedding_switch_provider_unreachable`) is set by the first run that got no answer, kept while the outage lasts, and cleared by the first run that gets through (it embedded something, or no group failed in it) or that another fault of the provider stopped: a host that limits the rate or refuses the key has answered. It is on the row because the job and the page can run in different processes. The `Run` answers it as `providerUnreachableSince` while the switch is `embedding` or `ready`.

**After the cut-over** the same rule decides for the documents left without a vector: a provider that cannot be connected to stops the run and counts no try against them, so their back-off does not grow with an outage. It is not work for the idle gate there, and nothing is recorded on the switch: the switch is over, and those documents wait for the next sweep (at most 30 minutes on an idle install), as before.

**Never twice.** A run picks only chunks with no side vector for the switch, and the insert is `ON CONFLICT DO NOTHING`. A run stopped part way leaves the next run the rest. `smoke:embedding-switch` proves it with an embed call that throws after 100 chunks of a 150-chunk document: the next run embeds the 50 left and no text twice.

## The API

All under `app/api/v1/admin/orchestration/embeddings/switch/`, platform admins only, at the install org only: the start and the cancel declare `writesSharedSettings`, and the two reads (the `GET` and the estimate, which name or count every org's documents) ask the same rule in their handler, `assertSwitchReadFromInstallOrg()` in `access.ts`, since a read may not declare a write. Rate-limited by the proxy.

| Method and path                       | Body                     | Answer                                      | Errors                                                                                        |
| ------------------------------------- | ------------------------ | ------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `GET .../embeddings/switch`           | —                        | `{ current, run, candidates }`              | 401, 403                                                                                      |
| `POST .../embeddings/switch/estimate` | `{ modelId, provider? }` | `{ chunks, orgs, estimatedCostUsd, local }` | 400; 422 `MODEL_NOT_ACTIVE`, `MODEL_AMBIGUOUS`, `MODEL_IN_USE`, `EMBEDDING_WIDTH_NOT_INDEXED` |
| `POST .../embeddings/switch`          | `{ modelId, provider? }` | `Run`, 201                                  | 409 `SWITCH_RUNNING`; 422 as estimate, and `NO_CURRENT_MODEL`                                 |
| `POST .../embeddings/switch/cancel`   | —                        | `Run`                                       | 404 `SWITCH_NOT_FOUND`; 409 `SWITCH_NOT_CANCELLABLE` (switching or done)                      |
| `POST .../embeddings/switch/cutover`  | `{ acceptUnfinished }`   | `Run` (`done`)                              | see [The cut-over](#the-cut-over)                                                             |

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
  "switchedAt": null,
  "providerUnreachableSince": null
}
```

The entry with `orgId: null` is the documents of no org. `failedDocuments` counts every org's failures. `providerUnreachableSince` is when the new model's provider stopped answering, while the job waits for it, else `null` (see [When the provider fails](#when-the-provider-fails)).

**Polling.** The screen reads the one `GET` while a switch runs. It is a handful of indexed reads plus one row per org; every few seconds is safe. The job moves progress once a tick (about a minute), so faster than that shows nothing new.

## The settings endpoint

`PATCH /api/v1/admin/orchestration/settings` refuses a change of the embedding model in use while vectors are stored, in any org: 409 `EMBEDDING_SWITCH_REQUIRED`, with `details.field` and `details.switchEndpoint` (`settings-guard.ts`). Which vectors count depends on the change:

| Change                                                                         | Refused while there is                                                                             |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `activeEmbeddingModelId` to another model                                      | a document (chunk) vector, or a document the last switch left to embed while a model is in use     |
| The same, while a switch is running                                            | any vector, a document's or a message's                                                            |
| `activeEmbeddingModelId` to `null`                                             | any vector                                                                                         |
| `defaultModels.embeddings`, while nothing is picked (the chain embeds with it) | any vector; pick a model instead                                                                   |
| `defaultModels.embeddings`, while a model is picked                            | always, unless it names the picked model or the value already stored: 409 `EMBEDDING_MODEL_PICKED` |

The last row is its own refusal (t-1282, `embeddingsDefaultHasNoEffect`): with a model picked that default decides nothing, so the save would answer 200 and change nothing. It is refused whenever a model is picked, one that cannot be used just now included (its provider switched off, say): the card is where to put that right. Its message names the Embedding model card, the only embedding control on the Settings page. The setup wizard, which has no card, offers the default while no model is picked. The backup import does not ask this rule: a bundle's default is restored as it was stored.

Picking the model already in use is not a change: an install on the fallback chain can pin the model it embeds with. With nothing stored, all of them change as before.

**Message vectors alone never hold a pick** (t-1256): a switch does not re-embed messages, so there is nothing for one to do. The save removes every message vector the new model did not make, in every org and in its own transaction (`direct-change.ts`; with more than 5,000 of them, the rest go in batches just before it, so saving again after a time-out carries on), clears the wait of replies that failed to embed, and the `embeddingBackfill` job re-embeds those messages at its own rate (25 per org per run). Until it has, conversation search finds fewer conversations. A reply being embedded with the old model as the pick changes is not stored: its insert checks that the pick is still the one it started with. While messages hold vectors, a model whose provider is not active or whose width no index serves is refused (422), as a switch refuses it.

## The cut-over

`POST /api/v1/admin/orchestration/embeddings/switch/cutover` with `{ "acceptUnfinished": boolean }` (a body of `{}` reads as `false`). Platform admins at the install org (`writesSharedSettings`). Logic in `cutover.ts`; it makes **no embed call**.

| Answer | Code                   | When                                                                                                                                                                                                                       |
| ------ | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200    | —                      | The `Run`, `done` (`switchedAt` set; documents left without a vector are still in `orgs[].failed`)                                                                                                                         |
| 404    | `SWITCH_NOT_FOUND`     | No switch was started, or the latest was cancelled                                                                                                                                                                         |
| 409    | `SWITCH_NOT_READY`     | The switch is still `embedding`, or already `done` (`details.state`)                                                                                                                                                       |
| 409    | `CUTOVER_IN_PROGRESS`  | Another cut-over holds the switch now, or took it over from this one (whose lease lapsed during a long move) and is finishing it                                                                                           |
| 422    | `DOCUMENTS_UNFINISHED` | Documents have a chunk with no new vector and `acceptUnfinished` is not `true`. Nothing changes. `details`: `{ switchId, unfinishedDocuments, failedDocuments }`. Counted now, across every org, not off the progress rows |
| 422    | `MODEL_NOT_ACTIVE`     | The new model can no longer embed a query: its model row, or its provider, was deactivated or lost its base URL since the switch started. Nothing changes                                                                  |

**What it does**, in order:

1. Takes the switch from `ready` to `switching`, with its own lease (`leaseUntil`, 5 minutes). The update waits for a re-embedding write in flight; after it, the job stores nothing (its writes check the state under a share lock) and stops before its next call.
2. Moves each group in **one transaction**: every org holding chunks, side vectors or a progress row, suspended ones included, oldest first, each as itself (`runAsOrg`); then the install org **together with the documents of no org**, under the system scope (at `single` one search reads both). In the transaction:
   - every chunk with a side vector takes its `embedding`, `embeddingModel`, `embeddingProvider`, `embeddingDimension` and `embeddedAt`, in one statement;
   - every other chunk of the group loses its vector, model, provider, width and time, so no row of the old model, or of no recorded model, is left;
   - each document left with a chunk that has no vector is recorded as a failure of the switch (reason "Not re-embedded before the switch…"; one that already failed keeps its reason);
   - the group's side vectors are deleted;
   - the group's progress row is marked `switched` (the `Run` reads it as `ready`).
3. Then, in one transaction: a chunk holding a vector of another model (an upload embedded it with the model in use while the cut-over ran) loses it and its document is recorded the same way; `activeEmbeddingModelId` becomes the new model's row; the switch is `done`.

**Search during the cut-over.** `embeddingModelForOrg()` (`model-for-org.ts`) answers which model an org's search uses: the new model once the org's progress row reads `switched`, otherwise the model in use (still the old one until step 3). The mark commits with the org's vectors, so a search's query sees the org wholly before its move or wholly after it, never mixed. A search reads the model, embeds its query, then queries: should the org's move commit in between, the query finds none of the old vectors, so a search that comes back empty asks the helper again and, when it now names the new model, searches once more with it. The same holds when the cut-over finishes in between: the empty search is run again when the model in use is no longer the one its query used. So no search is empty because of the switch; the rare one that straddles a move pays for two query embeddings, and both are in the spend it reports. Knowledge search embeds its query through `embedQueryForOrg()`; conversation search asks the same helper for the message store, which always answers the model in use (messages are not moved). Proved on the real database by `smoke:embedding-switch-cutover`, which stops between two orgs' moves and searches both. At rest (no switch `switching`) the helper costs one indexed read per search.

**Uploads during the cut-over** are embedded with the model in use, the old one. In an org not yet moved they lose that vector at its move; in an org already moved, at step 3. One whose embed call was still in flight when step 3 committed writes old-model vectors after it: for the first hour after the switch the job records such documents on each run. Either way their documents are re-embedded with the new model after the switch, and are out of search until then.

**Never twice; resumable.** A group already marked `switched` is skipped, so a cut-over stopped between groups (the request killed, a move failed, the process restarted) and run again moves only the rest. The lease is renewed before each group and checked inside each move. It is released at once when a call stops on an error, so asking again resumes; a cut-over whose process died is resumed by the `embeddingSwitch` job once its lease lapses, or by asking again then. While it is held, a second ask answers 409 `CUTOVER_IN_PROGRESS`.

**A limit.** Each org's move is one transaction of at most 4 minutes (`MOVE_TIMEOUT_MS` in `cutover.ts`), under the 5-minute lease. An org with so many chunks that its move takes longer rolls back whole and is retried, and never finishes. No install is near that size; raising both constants is the fix when one is (a recorded call on t-1253 asks the owner).

## After the switch

- **Search** answers from the new model for every org. The install's embedding model is the new one: uploads and queries embed with it.
- **Documents left without a vector** (they failed, the admin switched unfinished, their org was suspended, or they were uploaded during the cut-over) are out of search until the `embeddingSwitch` job embeds them with the new model. Each run it takes up to 5 per org, a call's worth of chunks each, with the same back-off and payer as the re-embedding; a document's record goes once every chunk has a vector of the new model, so the `Run` lists them until then. A suspended org's documents wait until it is active again, and while only they are left the job takes no lease and visits no org. Nothing is deleted.
- **Messages.** The `embeddingBackfill` job (every 15 minutes, per org) first removes up to **1,000** message vectors per org of the model the switch went from (and legacy rows recording no model, which search would otherwise read as the model in use), then re-embeds messages with none at its own rate (25 per org per run). This runs only while the latest switch that was not cancelled is `done` and its model is still the install's pick: the same model id and width, whichever provider's row is picked (t-1279). **Until the backfill has re-embedded an org's messages, its conversation search finds fewer conversations**: search reads only the model in use, so the old vectors were already out of it from the switch on. At 25 replies a run that is about 2,400 replies a day per org.
- **Config health** names `embedding_vectors_of_another_model` (warning) when a chunk or message vector of another model or width is stored and no switch is running. While the latest switch is `done`, message vectors of the model it switched from are the backfill's to remove and are not counted; any other is.

**What is not possible afterwards.** The old vectors are gone: there is no switching back except by starting another switch to the old model, which re-embeds everything again. Cancel exists only before the cut-over (`SWITCH_NOT_CANCELLABLE` once `switching` or `done`). The settings endpoint still refuses a direct change of the model while vectors are stored.

## Not built

- **The screen**: t-1254.
- **An app's own vector table joining the switch** (the registration seam in the design's "The app's part"): left out of t-1252, with a recorded call asking where it goes. Until then a switch does not re-embed an app's own table.

## See also

- [`knowledge.md`](./knowledge.md) — the vector columns, their per-width indexes, and search by model (t-1251)
- `scripts/smoke/embedding-switch.ts` (`npm run smoke:embedding-switch`) — start to cancel on a real database
- `scripts/smoke/embedding-switch-cutover.ts` (`npm run smoke:embedding-switch-cutover`) — the cut-over on a real database: a search between two orgs' moves, a stopped cut-over resumed, an unfinished document re-embedded after it, old message vectors removed and re-made
