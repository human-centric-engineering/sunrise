# Embedding switch (admin)

The "Embedding model" card on **Admin → AI Orchestration → Settings** (§132 t-1254). It changes the install's embedding model without emptying search: re-embed everything beside the old vectors, watch it, switch, and see what is still catching up. The mechanism behind it is [`orchestration/embedding-switch.md`](../orchestration/embedding-switch.md); the binding design is the Hub document `embedding-model-switch-agreed-design` and its four boards.

Platform admins, at the install org at `TENANCY_MODE=multi`. The words on the card are the boards'.

## Where it lives

| Piece                    | Where                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Mount (unchanged props)  | `components/admin/orchestration/active-embedding-model-form.tsx`, from `app/admin/orchestration/settings/page.tsx` |
| The card, fetch and poll | `components/admin/orchestration/embedding-switch/embedding-switch-card.tsx`                                        |
| Choosing                 | `embedding-switch/choosing-panel.tsx`                                                                              |
| Re-embedding, ready      | `embedding-switch/run-panel.tsx`, `org-progress.tsx`, `confirm-action.tsx`                                         |
| The rules, pure          | `embedding-switch/run-summary.ts`: row states, unfinished counts, progress, `POLL_INTERVAL_MS`, `ROW_CAP`          |
| Strings                  | `englishOnly.orchestration.embeddingSwitch` in `lib/i18n/messages/en.json`                                         |
| Endpoints                | `API.ADMIN.ORCHESTRATION.EMBEDDING_SWITCH`, `…_ESTIMATE`, `…_CANCEL`, `…_CUTOVER` in `lib/api/endpoints.ts`        |

## The four states

The card reads one `GET .../embeddings/switch` (`{ current, run, candidates }`) and picks its state from `run.state`:

| `run`             | The card shows                                                                                                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| none, `cancelled` | **Choosing.** In use; "Change to" (every candidate; one with `selectable: false` is disabled with its `whyNot`); after a pick, "What switching will do" from the estimate; "Start re-embedding". |
| `embedding`       | **Re-embedding.** "Re-embedding, N% done." notice, progress bar, chunks / cost so far / failed, the per-org table, "Cancel the change", "Switch now" disabled.                                   |
| `ready`           | **Ready.** With unfinished documents: the amber notice, the list of unfinished documents with reasons, "Cancel the change", "Switch now". With none: "Ready to switch."                          |
| `switching`       | "Switching to …" notice and progress; no buttons (cancel is refused once switching).                                                                                                             |
| `done`            | **After.** "Switched on … at …", what is still catching up, then the picker again.                                                                                                               |

**The estimate.** Picking a model posts the estimate once (`{ modelId, provider }`). The cost line reads "about $X, paid by the install, not charged to any organisation"; `estimatedCostUsd: null` reads "not known" (never `$0` or free); `local: true` reads "free". A refused estimate (422) shows through `<SaveError>` and the start stays disabled.

**While the provider cannot be reached** (`run.providerUnreachableSince`, t-1285), a second notice under the first, in the warning style, names the new model, says since when its provider has not answered, that re-embedding keeps trying, that search still answers from the old model, and that nothing is lost. It shows while re-embedding and at ready, beside the progress, and Cancel stays available.

**Nothing stored: no switch.** When `current` is `null`, or the estimate counts `chunks: 0`, there is nothing to re-embed. The card offers "Use this model", which `PATCH`es the settings with the matrix row's id, then reads the `GET` again: a new install picks its model with no switch. With no model in use the card never offers a start, even after the settings refuse (the server would refuse the start too, `NO_CURRENT_MODEL`); if the page's matrix list lacks the picked model, it says so instead of saving. If the settings still answer `409 EMBEDDING_SWITCH_REQUIRED` (message vectors stored with no chunk, which `settings-guard.ts` counts), the refusal shows and the card offers "Start re-embedding" instead.

**Cancel and Switch now** each open one dialog. The request is sent only from it, and the dialog stays open while it runs, so a refusal (any 409 or 422, with the server's message) shows inside it through `<SaveError>` (`.context/ui/form-errors.md`). Switch now sends `acceptUnfinished: true` only when documents are unfinished, and the dialog says what that does ("… will drop out of search for … until re-embedded"); with none it sends `false`. The card does not poll a `ready` run, which can still move (a document added, a retry that worked), so Switch now reads the `GET` before it asks, and the question and `acceptUnfinished` follow what is true then. It asks only when that read worked and the run is still `ready`; otherwise the card shows what changed. After a refused switch it reads it again; after one that answers `done`, it reads it for the new model in use. A read that fails after a change that went through keeps the card and says the change went through.

With no embedding model in the matrix, the picker says to add one in Provider Models.

## The per-org table

Drawn from `run.orgs` in the one answer: no row asks the server for anything.

- Order: rows with failed documents, then those re-embedding, then those done. Orgs not started (nothing done, nothing failed) fold into "N more organisations · Waiting".
- The documents of no org (`orgId: null`) are "Documents in no organisation".
- Past 50 listed rows (`ROW_CAP`), the first 50 show and "Show all N" reveals the rest. The unfinished list is capped the same way.
- With one group (single-org mode, or every document in one org) there is no table: the totals above it say the same. The unfinished list then has no Organisation column.
- "Unfinished" is each org's failed documents (by name, with the recorded reason) plus, once the run is ready, a count of any documents it has not finished (a document added after `ready` moves its org back to embedding; the `Run` names only failed documents).

## Polling

Every 5 seconds (`POLL_INTERVAL_MS`) while the run is `embedding` or `switching`; it stops on any other state and on unmount. Each poll schedules the next only after it answers. Progress moves once per maintenance tick (about a minute), and the card says so. A failed poll says "Progress could not be checked just now. Trying again." and tries on the next interval.

## When the `GET` fails

The card keeps its heading and shows, in place of its body, the server's message for a 403 (a platform admin switched into a customer org: the switch can be viewed only from the install organisation), or "The embedding model could not be loaded." otherwise, with "Try again". No picker shows, so nothing changes blind. Where shared settings are read-only, every action is disabled.

## Strings

`englishOnly.orchestration.embeddingSwitch`: the orchestration console stays English under every locale (§138), and a fork rewords "organisation" with `overridePlatformMessages('en', …)`. Numbers, money and dates go through `useFormatter()` and the named formats.

## Differences from the boards

- Ready: "They are tried again every 15 minutes" reads "They keep being tried again in the background": the job backs off (15 minutes, doubling, to a day) after three tries.
- After: the board's "1,204 older messages" reads "older messages": the `Run` carries no message count.
- The provider is shown by its slug (`openai`, `ollama`), with no "(local)": the `GET` names the slug only.
- After: the notice stays while the latest run is `done`. Its catching-up sentence names documents only while some are unfinished; the line about messages is a general one, since nothing reports when they are done.
- Started today, the notice gives the time alone; otherwise the date and time.

## Testing

`tests/unit/components/admin/orchestration/embedding-switch/`: the four states from `GET` answers in the designed shape, found by their words; the estimate called once; disabled candidates; the one-`GET` table; the asks; `acceptUnfinished`; polling start and stop with fake timers; failures through `<SaveError>`. The cut-over endpoint (t-1253) is mocked to the design's contract.
