# Changelog

All notable changes to Sunrise will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/) — see
[`VERSIONING.md`](./VERSIONING.md) for the public-surface contract and the
release process.

> **Status: `0.x` alpha.** The strict SemVer contract activates at `1.0.0`.
> During `0.x`, forks should expect real merge work between any two releases.
> See [`VERSIONING.md`](./VERSIONING.md#0x-alpha-semantics--loose-by-design)
> for what the version commits to (and does not) at this stage.

---

## [Unreleased]

### Added

- **A reference on every server failure** (sunrise#1559, t-1268): a 5xx answer
  carries `error.reference`, a short code such as `K7QM-3XTP` that is also on
  the failure's log line, beside the request ID. `<SaveError>`,
  `RouteErrorBoundary` and `app/global-error.tsx` show it. Failures the person
  can fix (4xx) have none. For a fork's own routes and streams:
  `recordFailure(message, error, options)` (`lib/errors/failure.ts`) logs a
  failure and returns its reference; `errorResponse()` takes `reference` and
  `request`; `handleAPIError(error, { request })` and `sseResponse()`'s
  `request` put the request ID on the line in a route with no guard. In the
  browser: `APIClientError.reference`, `SaveFailure.reference`,
  `<ErrorReference>`, `ErrorCard`'s `reference` prop and `useErrorReference()`.
  An `errorResponse()` with a 5xx status and no `reference` now logs a line of
  its own, so a route that logs first gets two until it uses `recordFailure()`.
  A test that compares a whole 5xx body needs the new field. Guide:
  `.context/errors/error-references.md`.
- **`onRequestError` in `instrumentation.ts`** (t-1268): pages that fail while
  rendering on the server are now logged through `logger`, with the route
  pattern and the reference their error page shows.
- **`POST /api/v1/client-errors`** (t-1268): where the error pages report a crash
  in the browser. Public, capped per IP by a new rule in `RATE_LIMIT_POLICY`,
  1 KB at most, and it takes only listed values.
- **`BaseCapability.storedResult(args, result)`** (sunrise#1540, t-1265): a
  capability can choose the copy of its result that a chat conversation keeps.
  The chat handler stores what it returns on the tool message
  (`AiMessage.content`, `metadata.result`) and in the evaluation log, on every
  path; the model, the `capability_result` event and the trace still get the
  full result within the turn, and later turns see the stored form. Default:
  the result unchanged. Guide: `.context/security/pii-redaction.md`.
- **Tool-narrowing seam for chat** (sunrise#1507, t-1264): a fork can choose
  which of an agent's tools each person is offered in chat, without one agent
  per role. Register with `registerToolNarrower(key, narrower)` from
  `@/lib/orchestration/chat` in the new scaffold `lib/app/tool-narrowers.ts`
  (`initAppToolNarrowers()`); types `ToolNarrower` and `ToolNarrowingRequest`.
  A narrower is handed the turn (agent, person, context, scope hint, the bound
  tool names) and returns the names to keep. It can only take tools away, and
  the narrowed list is also what dispatch accepts. It fails closed: a narrower
  that throws or takes over 5 seconds leaves that turn with no tools, and an
  init that throws leaves every turn with no tools until fixed. With nothing
  registered, nothing changes. Guide: `.context/orchestration/chat.md`.
- **Tool narrowing in workflows started from chat** (t-1266): a workflow a chat
  turn starts with `run_workflow` is narrowed for the same person. Each
  `agent_call` step (and `orchestrator` delegation) offers, and accepts, only
  the tools the narrowers keep for that person, under the same fail-closed
  rules. A `tool_call` step whose fixed tool they drop fails with
  `tool_narrowed`. `ToolNarrowingRequest` gains an optional
  `workflow: { slug, executionId, stepId }`, set only inside such a run. The
  person is saved on a new nullable `AiWorkflowExecution.toolNarrowing`
  column (migration `20261217100000_workflow_execution_tool_narrowing`), so it
  holds across an approval pause and resume. Runs not started from chat
  (schedules, webhooks, admin runs and reruns) are unchanged.
- **Admin page parts** (sunrise#1444): `PageHeader`, `SectionCard`, `TableCard`,
  `SettingsRow` and `Note` in `components/admin/page-parts/`, for a fork's admin
  pages as well as Sunrise's. A page header has no title of its own (the header
  strip is the page's title), shows links to other pages as visible buttons,
  and uses a ⋯ menu only for two or more actions. Guide:
  `.context/ui/admin-page-parts.md`.
- **Theme variables for the admin canvas and status tones**: `--color-canvas`
  and `--color-tone-{info,success,warning,danger}` with their `-foreground` in
  `app/globals.css`. Every colour in the page parts and in the admin pages
  outside orchestration (their forms, banners and status cards included) now
  comes from a theme variable, none written into a class, so setting them per
  surface in `app/brand-theme.css` restyles those pages without editing them.
  The guide lists which variable colours what. Field errors use
  `--color-destructive` and checkboxes `--color-input`. The orchestration
  and price list pages follow suit (t-1260), with nine category variables,
  `--color-category-1` to `--color-category-9`, for things told apart by
  colour rather than judged by it (step types, model capabilities, chart
  series, document clusters).
- **`useThemeColours(names, fallback?)`** (`lib/hooks/use-theme-colours.ts`,
  t-1260): the current values of theme colour variables, for a canvas chart
  that is handed colours as strings. It reads them again when the theme or
  surface changes.
- **`StatusPage` takes `headingLevel`** (`'h1'` by default, or `'h2'`), for a
  page that shows the status as one section under a title of its own.
- **§132 embedding switch admin screens** (t-1254): the "Active embedding model" picker on the orchestration settings page is replaced by the "Embedding model" card (`ActiveEmbeddingModelForm`, same props): choose a model and see what switching will do, watch the re-embedding per org, cancel or switch (asked once each), and see what is still catching up afterwards. It polls `GET .../embeddings/switch` every 5 seconds while a switch is embedding or switching. With nothing stored it still sets `activeEmbeddingModelId` directly; it no longer offers clearing back to the legacy fallback. New endpoint constants `API.ADMIN.ORCHESTRATION.EMBEDDING_SWITCH`, `EMBEDDING_SWITCH_ESTIMATE`, `EMBEDDING_SWITCH_CANCEL` and `EMBEDDING_SWITCH_CUTOVER`; new catalogue keys under `englishOnly.orchestration.embeddingSwitch`. See `.context/admin/orchestration-embedding-switch.md`.
- **§132 embedding switch run: start, re-embed beside, cancel** (t-1252): a change of embedding model no longer empties search. New models `AiEmbeddingSwitch` (shared settings: the switch, `embedding` → `ready` → `switching` → `done`, or `cancelled`), `AiEmbeddingSwitchOrg` (each org's progress and cost), `AiEmbeddingSwitchFailure` (a document that failed, with its reason) and `AiKnowledgeChunkSwitchVector` (the side table: a chunk's vector from the new model, with its model, provider and width), migration `20261216110000_embedding_switch`; the last three carry `orgId`, the `org_isolation` policy and rows in the org manifest, and `AiEmbeddingSwitch.startedBy` is SetNull and in the subject manifest. New routes under `/api/v1/admin/orchestration/embeddings/switch` (platform admins at the install org): `GET` (`{ current, run, candidates }`), `POST` (start, `{ modelId, provider? }`, 201 with the `Run`, 409 while one runs, 422 for a model that is inactive, in use or of a width with no index), `POST estimate` (`{ chunks, orgs, estimatedCostUsd, local }`) and `POST cancel`. New platform job `embeddingSwitch` (every tick, system scope; one read at rest) re-embeds each org's chunks through `forEachOrg`, 200 a run, beside the old vectors; search reads none of them until the cut-over (t-1253). Who pays is `whoPaysForEmbeddingSwitch()` in `lib/orchestration/knowledge/embedding-switch/payer.ts`: the operator by default, so the cost row carries no org, no balance is debited and no org cap counts it; an app answers `'org'` to charge the org. An operator-paid call runs inside the new `runAsOperatorPaidCall()` (`lib/orchestration/llm/spend-caps.ts`), which holds it to the global cap only, not the org's cap, balance or price list. `PATCH /api/v1/admin/orchestration/settings` now refuses a change of the embedding model in use while any vector is stored (409 `EMBEDDING_SWITCH_REQUIRED`, `details.field`): `activeEmbeddingModelId` to another model, or `defaultModels.embeddings` while nothing is picked; it points at the switch. See `.context/orchestration/embedding-switch.md`.
- §132 embedding switch cut-over; direct change of active model refused when vectors exist (t-1253): new `POST /api/v1/admin/orchestration/embeddings/switch/cutover` (`{ acceptUnfinished: boolean }`, platform admins at the install org) answers the `Run` once search has moved: each org's chunks take their new vectors in one transaction per org (the install org with the documents of no org), chunks with no new vector lose theirs and their documents are listed as failed, the side rows go, then `activeEmbeddingModelId` becomes the new model and the switch is `done`; 404 `SWITCH_NOT_FOUND`, 409 `SWITCH_NOT_READY`, 409 `CUTOVER_IN_PROGRESS`, 422 `DOCUMENTS_UNFINISHED` (`details.unfinishedDocuments`, `details.failedDocuments`; nothing changes), 422 `MODEL_NOT_ACTIVE` (the new model can no longer embed). A cut-over stopped between orgs is resumed by asking again or by the `embeddingSwitch` job, which also embeds, after `done`, the documents left without a vector. New `embeddingModelForOrg()` / `embedQueryForOrg()` (`lib/orchestration/knowledge/embedding-switch/model-for-org.ts`): during the cut-over an org already moved searches with the new model and one not yet moved with the old; knowledge search and conversation search (new `embedConversationQuery()`) embed their query through it. The `embeddingBackfill` job first removes up to 1,000 message vectors per org of a model switched from (`removeSwitchedOutMessageEmbeddings()`), and the backfill re-embeds them; its result gains `removedOld`. New config-health check `embedding_vectors_of_another_model` (warning). The backup import no longer restores `defaultModels.embeddings` when the settings endpoint would refuse it (the refusal itself is t-1252's): it keeps the current value and warns. See `.context/orchestration/embedding-switch.md`.
- **§128 privacy adapter conformance kit** (§128 t-1249): new `lib/privacy/adapters/conformance.ts`, test code an app runs from its own vitest file against its own detector. `checkPrivacyDetector(detector, { timeoutMs?, graceMs?, stalled?, probes?, corpus? })` returns a `PrivacyConformanceReport` (`passed`, `checks`, `corpus`) with five checks (`CONFORMANCE_CHECKS`): `offsets` (a probe value lands on the same characters with emoji before it, `ASTRAL_PREFIX`, `CONFORMANCE_PROBES`), `timeout` and `abort` (the signal is honoured; `not_shown` when the detector finished first and no `stalled` copy was passed), `well_formed` and `declared_types` (every answer is one the runner accepts). `assertPrivacyDetectorConforms(report)` throws listing each failed check. `scorePrivacyDetectorOnCorpus(detector)` scores it on the PII corpus, development and held-out, with recall, precision and core's `baseline.json` figures per entity type: a report, not a bar. It imports `tests/fixtures/`, so nothing in production may import it (`conformance-imports.test.ts`). Copy-in recipes for Presidio, AWS Comprehend and Azure PII under `.context/privacy/recipes/`, each with its kit test; none run against the live service, and no vendor package is added.
- **HTTP privacy detector and org approval of privacy services** (§128 t-1247): `createHttpPrivacyDetector(config)` in new `lib/privacy/adapters/http-detector.ts` (`HttpPrivacyDetectorConfig`, `HttpDetectorError`, `HTTP_DETECTOR_MAX_RESPONSE_BYTES` (1 MiB), `HTTP_DETECTOR_HEALTH_TIMEOUT_MS`) makes a detector from config alone: `POST { text, language? }`, answer `{ spans: [{ type, start, end, confidence }] }`, code-point offsets converted (`offsets: 'utf16' | 'code_points'`, no default), the key read from the environment variable `key.env` names, `self_hosted` may also be on loopback or the private network (link-local and metadata never), `external` only at a public https address with a `jurisdiction`, every connection through the safe dispatcher, redirects refused. An `external` detector or sensitivity classifier now runs at `TENANCY_MODE=multi` only for an org that approved it (and, if the org is held to some countries, whose jurisdiction is one of them); otherwise it is not called: a detector is reported with the new `AdapterFailureReason` `not_approved` and its `required` flag; a classifier is listed in the new `ClassificationResult.notApproved`, and is a `not_approved` failure only when no other classifier looked at the call. `GET` answers `appInitFailed`; a `PUT` that approves anything is refused (409 `PRIVACY_INIT_FAILED`) while the app's privacy init has failed; `{ approved: [] }` still revokes. `isPrivacyServiceApproved()` and `permitsPrivacyService()` in `lib/orchestration/llm/org-provider-policy.ts`; `orgProviderPolicyScope()` takes an optional org id. The approval is stored as `Org.settings.providers.privacyServices` (adapter ids; `orgProviderPolicySchema` gains the optional key; `writeOrgPrivacyServices()` in `lib/tenancy/org-settings.ts`, and `writeOrgProviderPolicy()` now keeps it). New route `GET`/`PUT /api/v1/admin/orgs/[id]/privacy-services` (`{ approved: string[] }`, platform staff, audited as `org.privacy_services.replace`). With no `external` adapter registered, nothing changes. **Upgrade and rollback:** the provider slice is read `.strict()`, so code from before this release reads an org whose slice holds `privacyServices` as approved for no provider. Approve no privacy service until every process runs this release, and before rolling back past it revoke every org's privacy services (`PUT … { approved: [] }` removes the key).
- **§128 privacy adapter list endpoint and admin screens** (t-1248): new route `GET /api/v1/admin/orchestration/privacy/adapters` (platform staff, read-only) lists every registered detector and sensitivity classifier with `source` (`sunrise` or `app`), `egress`, `jurisdiction`, `required` (`null` for a classifier), `timeoutMs`, `replaces`, `health` (`no_check`, `responding`, or `not_responding` with a `reason` and a plain-text `detail`; every `health()` is asked side by side, each cut off at 6 s) and, for an `external` adapter at `TENANCY_MODE=multi`, `approvals: { approved, of }`, the orgs other than the install org the runner would call it for, counted from one query; plus `replaced` (each core adapter an app replaced and what replaced it) and `appInitFailure` / `coreFailure` with the stage's remedy. The orchestration settings page shows it as a read-only **Privacy adapters** card below LLM privacy, loaded once per page load and by "Check again"; the staff org page gains a **Privacy services** card over `GET`/`PUT /api/v1/admin/orgs/[id]/privacy-services`. New catalogue keys under `englishOnly.orchestration.privacyAdapters` and `englishOnly.staff.privacyServices`; `API.ADMIN.ORCHESTRATION.PRIVACY_ADAPTERS` and `API.ADMIN.orgPrivacyServices()`. The `admin-org-read` rate-limit rule now also covers `GET /api/v1/admin/orgs/[id]/privacy-services`.
- **Config health flags a failed billing setup whatever `BILLING_PROVIDER` says** (§144 t-1242): new check `billing_setup_failed` (critical) while this process's `initAppBilling()` gate settled failed (`billingPlansFailed()`), so an app that charges for AI use with no payment provider is told too. Its words are new catalogue keys under `englishOnly.configHealth.billingSetupFailed` (`label`, `description`, `remediation`), rewordable with `overridePlatformMessages('en', …)`. For the same fault, `billing_provider` no longer applies when its reason is `registration_failed`, and `billing_fallback_plan` no longer applies while the setup failed, so admins see one item.
- **Staff can try a waiting AI charge now, one or all, from the org page** (§144 t-1237): new route `POST /api/v1/admin/orgs/[id]/balance/waiting-charges/retry` (`{ costLogIds }`, 1 to 100, platform staff from the install org, audited as `org.balance.charges_retried`; `retryWaitingCharges()`, `MAX_RETRY`, `COST_ROW_MISSING` and the `WaitingChargeRetry` type in `lib/billing/balance/staff.ts`). It charges each at once, whatever the org's status now (an exempt or suspended org's included), and answers `retried`: per charge `charged` with `amountMicros`, `already_charged`, `written_off`, `not_charged`, or `failed` with the error's `code`. Refused, trying none, when any named charge stopped waiting or its cost row is gone (`cost_row_missing`). `GET /api/v1/admin/orgs/[id]/balance` adds `costRowMissing` to each of `waitingCharges` and `waitingNotRetried` (`exempt`, `suspended` or null). New catalogue keys under `englishOnly.staff.orgAi.forms.retry` and `englishOnly.staff.orgAi.balance.waiting` (`notRetried`, `costRowMissing`); `explain` and `readOnly` reworded.
- **How long an erased org's financial records are kept is the app's to set** (§144 t-1230): `setFinancialRecordRetention({ years })` from `initAppBilling()` (new `lib/billing/retention.ts`: `FinancialRecordRetentionDefinition`, `DEFAULT_FINANCIAL_RECORD_RETENTION_YEARS` (7), `MAX_FINANCIAL_RECORD_RETENTION_YEARS` (100)), read with `financialRecordRetentionYears()` in `lib/billing/plans.ts`; whole years from 1 to 100, checked, and rolled back by the billing init gate. Not part of `setAiCharging()`: the records exist whichever way the app charges. With none declared the retention job keeps detached ledger entries, lots and payments for seven years, as before.
- **A failed AI charge is kept until it is charged or written off** (§144 t-1233): new model `FailedAiCharge` (migration `20261211140000_failed_ai_charge`), one per cost row whose charge was tried and failed, Cascade on the org and in the org export (`billingWaitingCharges`). `aiChargeSweep` retries recorded rows whatever their age (what the new rows left of the run's 200, at least `SWEEP_RETRY_BATCH`, 50) and deletes the record once the charge goes through. New route `POST /api/v1/admin/orgs/[id]/balance/waiting-charges` (`{ costLogIds, reason }`, platform staff, audited as `org.balance.charges_written_off`, `writeOffWaitingCharges()` in `lib/billing/balance/staff.ts`) writes one off or several: a zero `USAGE` entry with `notCharged: 'written_off'`. `GET /api/v1/admin/orgs/[id]/balance` answers `waitingCharges` and `waitingChargesTotal`. The warning level is the app's: `waitingChargeAlertMinutes` beside the rest of `setAiCharging()` (whole minutes, 1 to 1440, default 60; `DEFAULT_WAITING_CHARGE_ALERT_MINUTES`, `MAX_WAITING_CHARGE_ALERT_MINUTES`, read with `waitingChargeAlertMsOf()`), checked, frozen and rolled back by the billing init gate. New catalogue keys under `englishOnly.staff.orgAi.balance.waiting` and `englishOnly.staff.orgAi.forms.writeOff`.
- **A refund has no fixed effect on credits: a record, one rule the app sets, and staff by default** (§144 t-1239): new model `BillingPaymentReversal` (migration `20261213110000_refund_decisions`), one row per refund Sunrise learns of and per lost dispute, tied to its payment (unique per payment and key, so a replayed or reordered event makes no second), SetNull on the org, in the org export (`billingPaymentReversals`) and the retention prune (`reversalsDeleted`). `setAiCharging()` takes `refundDecision(facts)`, answering `{ action: 'remove', micros, reach: 'pack' | 'balance' | 'below_zero' }`, `{ action: 'keep' }` or `{ action: 'ask' }` (a rule that throws leaves it for a person); `defaultRefundDecision` (a refund waits for a person; a lost dispute removes the pack's credits less what was removed, below zero), `refundDecisionOf()` and the types are exported. Every removal is cut to the pack's credits less what expired and what was already removed; while a payment has a failed refund whose removed credits staff have not settled, a new record for it is left for a person and the rule is not asked. New action `decideRefund(orgId, recordId, { decision, reason, actor })`, applied once (`ALREADY_DECIDED`, a new `BalanceErrorCode`), and `settleFailedRefund()`, both exported from `@/lib/billing/balance`, writing the ledger entries and an admin audit row in one transaction (`org.balance.refund_decided`, `org.balance.refund_failure_settled`); route `POST /api/v1/admin/orgs/[id]/balance/refund-decisions`. The staff balance read answers `refundRecords`, listed on the staff org page with three acts. `ProviderPayment` gains the optional `refunds` (`ProviderRefund`: reference, amount, status, reason, note); the Stripe adapter lists them, with the note from a refund's `sunrise_note` metadata. New config-health check `ai_charging_refund_undecided` (warning, a record undecided over a day). `LockedLedger.draw()` takes an optional movement.
- **Staff are told when a pack's refund fails at the payment provider** (§144 t-1232, reshaped by t-1239): `refundedMinor` counts only the refunds that stand; the Stripe adapter subscribes to `charge.refund.updated` and `refund.failed` (add both to the webhook endpoint) and lists a payment's refunds. A refund that fails after credits were removed for it marks its record (`BillingPaymentReversal.failedAt`), with no ledger entry and no balance change. Config-health check `ai_charging_refund_failed` (warning, presence only). Staff give the credits back or leave the balance alone through `POST /api/v1/admin/orgs/[id]/balance/refund-decisions` (`decision: 'settle_failure'`).
- **What a price rise does to automatic top-up is the app's to choose** (§144 t-1229): `topUpPriceRise` beside the rest of `setAiCharging()` (`lib/billing/ai-charging.ts`, `TOP_UP_PRICE_RISE_RULES`, read with `topUpPriceRiseOf()`), checked, frozen and rolled back by the billing init gate: `'pause'` (the default) or `'charge'`. New column `OrgBillingAccount.topUpPriceRoseAt` (migration `20261211130000_top_up_price_rise`), new `TopUpState` `price_rose` and `TopUpView.priceRise` (when, the price agreed, the price now), and `price_rise` in `TopUpStoppedReason` with `agreedPrice` and `newPrice` on `TopUpStoppedEmail`. The terms' price paragraph is now one key per rule, `admin.billing.topUp.terms.priceRisePause` and `priceRiseCharge`; `priceChanges` is removed, so a fork that overrode it rewords the key for its rule instead (an override of the old key is dropped with a warning).
- **The billing read says whose rule decides who may buy** (§144 t-1228): `GET /api/v1/orgs/[id]/billing` answers `whoMayBuy`, `'owner'` when the app set no answer and `'app'` when it set one with `setWhoMayBuy()`, read by `whoMayBuyRule()` in `lib/billing/buyers.ts`. The billing page names the owner to a viewer who may not buy only under `'owner'` (new catalogue key `admin.billing.mayNotBuy` and `admin.billing.status.pastDueHelpViewer` / `incompleteHelpBuyer` / `incompleteHelpViewer`); the balance card and top-up section never tell such a viewer to buy, turn on, raise or agree (`…Viewer` keys under `admin.billing.prepaid`). A fork that reworded `admin.billing.ownerOnly` for its own answer can reword `admin.billing.mayNotBuy` instead.
- **A rate-limit tier for the staff org page's reads** (§144 t-1227): built-in tier `admin-org-read` (120/min per staff member, `RATE_LIMIT_ADMIN_ORG_READ`, `adminOrgReadLimiter`) in `RateLimitTier` and `RATE_LIMIT_TIERS`, and a policy rule ahead of the admin rule for `GET`/`HEAD` of `/api/v1/admin/orgs/[id]` and its `providers`, `privacy`, `entitlements`, `meters`, `plan`, `pricing-terms` and `balance`, and of `/api/v1/admin/subdomains` when narrowed to one org with `orgId`. Writes to them, and every other admin route, keep the `admin` tier at 30/min. A fork that indexes the policy table by position: the admin rule is now `RATE_LIMIT_POLICY[3]`.
- **The staff price list page** (§144 t-1223): `/admin/billing/price-book`; `GET /api/v1/admin/billing/price-book` now also answers each version's `pinnedOrgs`, `publishedByName` and the draft's `startedByName`, and `charging`; `GET …/price-book/[id]` answers the draft's `publishProblems` and `modelsWithoutRate` (both `null` on a published version).
- **Who may commit an org to paying is the app's to decide** (§144 t-1225):
  `setWhoMayBuy((buyer) => boolean)` in `lib/billing/buyers.ts`, called from
  `initAppBilling()`, answers for plan checkout, the portal, the signup plan,
  pack checkout and automatic top-up's three routes, and for the billing
  page's `mayChange`. With none set, the org's OWNER may, as before
  (`ownerMayBuy`). `assertMayChangeBilling()` checks its four floors first,
  which no answer lifts: a browser session, not a support session, acting in
  the org, not the install org. An answer that throws or returns anything but
  a boolean refuses; the billing init gate snapshots it. A refusal under an
  app's answer reads "You may not change this organisation's billing". See
  `.context/billing/billing.md#who-may-do-what`.
  Its answer now also decides who is told of automatic top-up (t-1234):
  every top-up email goes to the members it admits, asked per member with no
  session by `buyersToTell()`, and always to the org's OWNERs; a member whose
  answer throws or is not a boolean is left out and logged. With none set,
  the OWNERs alone, as before. The two top-up emails no longer say the
  reader is an owner (`emails.topUpNeedsYou` subject, preview and heading,
  and both `fineprint` keys reworded), and the terms' `maximum` paragraph says who is told.
- **Tax at checkout** (§145 t-1210): `setBillingTax({ mode })` in
  `lib/billing/tax.ts`, called from `initAppBilling()`, chooses `none` (the
  default: every checkout sends exactly what it sent before) or `provider`,
  under which subscription checkout asks the payment provider to calculate
  and collect tax and to collect a tax ID and the billing address. Read with
  `billingTaxMode()` in `lib/billing/plans.ts`; held in the billing init
  gate's snapshot, so an init that throws leaves `none`. Under `provider`,
  a provider that cannot calculate tax starts no checkout: 409 with
  `details.reason` `tax_unsupported`, while the webhook, usage reports and
  portal keep running; config health shows `billing_tax_unsupported`. The
  Stripe adapter maps the instruction to `automatic_tax`,
  `tax_id_collection`, `billing_address_collection: 'required'` and
  `customer_update`. See `.context/billing/billing.md#tax-at-checkout`.
- **`BillingProvider.createCheckout`'s optional `tax` input**
  (`TaxInstruction`: `calculate`, `collectTaxId`, `collectBillingAddress`;
  t-1210). Left out, no tax, as before; an adapter a fork already has keeps
  compiling.
- **`BillingProvider.capabilities`** (`BillingCapabilities`, introduced
  with the one field `tax`: `calculates`, `own`, or left out for none;
  t-1210), and the same value as `tax` on `registerBillingProvider()`'s
  registration, so config health reads it without building the adapter. A
  built adapter whose `capabilities.tax` differs from its registration
  fails to build. A fork's provider that declares nothing is unaffected
  until its app chooses `provider` tax.
- **Selling prepaid packs through any billing provider** (§144 t-1217):
  `POST /api/v1/orgs/[id]/billing/packs/checkout` (`{ packKey }`, an org
  OWNER acting in it) starts a hosted checkout for one pack of the org's
  price list, in the org's billing currency, and answers `{ url, paymentId,
  currency, priceMinor }`. One open pack checkout per org, until its page at
  the provider expires (409 `checkout_open`, 35 minutes); a provider that cannot take a one-off payment is
  409 `provider_cannot`, with a sentence, and config health shows
  `billing_packs_unsupported`; a pack taxed when spent through a provider
  whose tax is its `own` is 409 `tax_unsupported`, and
  `billing_tax_unsupported` now covers it. The webhook's new
  `payment_changed` event fetches the payment and adds exactly one lot per
  paid payment, with its money value, tax and invoice reference, and keeps
  a record of each refund and a lost dispute for the app's rule or staff to
  decide (t-1239). `npm run smoke:packs` proves it on a real database.
- **The `BillingPayment` model** (§144 t-1217, migration
  `20261207120000_billing_payment`): one row per pack checkout, with the
  pack, the version, the currency, the price expected, what was paid and
  the tax, what was refunded, the dispute and the provider's payment and
  invoice references. `BillingLot.paymentId` is unique: one lot per
  payment. A financial record, SetNull on the org, in the org export
  (`billingPayments`).
- **The provider interface for one-off payments** (§144 t-1217), all
  optional so an adapter a fork already has keeps compiling:
  `BillingCapabilities.oneOffCheckout`, `.refundEvents` and
  `.chargeWithoutCustomer`; `BillingProvider.createPackCheckout`
  (`PackCheckoutInput`) and `fetchPayment` (`ProviderPayment`); the
  `payment_changed` kind of `BillingEvent` and its `paymentRef`; and
  `oneOffCheckout` on `registerBillingProvider()`'s registration, read by
  config health without building the adapter (a built adapter that differs,
  or that declares it without both methods, fails to build); and an
  optional `{ only: 'subscription' }` on `expireOpenCheckouts`, which a
  subscription checkout now passes: an adapter that sells packs must then
  leave a pack's open page alone. The Stripe adapter implements them: a payment-mode
  Checkout Session with an invoice, and seven more webhook events (see
  `.context/billing/billing.md#setting-up-stripe`).
- **Automatic top-up of a prepaid balance** (§144 t-1218):
  `GET` / `PUT` / `DELETE /api/v1/orgs/[id]/billing/top-up` (an org OWNER
  acting in it) read the settings, the state and the terms to agree to (in
  the viewer's language, with a digest), turn top-up on or change its
  threshold, pack and monthly maximum by agreeing to them, and turn it off.
  A provider that cannot charge without the customer is 409
  `provider_cannot`, and config health shows `billing_top_up_unsupported`;
  terms that changed since they were shown are 409 `terms_changed`. With no
  card saved, `PUT` answers `cardNeeded: true` and the pack checkout, which
  now saves the card while top-up is on, resumes it once paid. A debit that
  leaves the balance below the threshold marks the account; the new per-org
  maintenance job `balanceTopUps` (every tick, appended to
  `backgroundTasks`) charges it, never two in flight and never past the
  monthly maximum, and the lot arrives by the webhook. A declined charge
  pauses top-up and emails the owners (`emails/top-up-stopped.tsx`); a bank
  wanting the cardholder emails them its link
  (`emails/top-up-needs-you.tsx`). `npm run smoke:top-up` proves it on a
  real database.
- **The `TopUpConsent` model** (§144 t-1218, migration
  `20261207130000_top_up_consent`): who agreed to automatic top-up, when,
  the exact text and its locale, the settings and the price list version,
  and when it ended. SetNull on the org and on the user; in the subject
  export (`topUpConsents`) and the org export. `BillingPayment` gains
  `savesPaymentMethod`, and `OrgBillingAccount` `topUpMaximumNotifiedAt`.
- **`BillingProvider.chargeForPack`** (§144 t-1218, optional):
  `ChargeForPackInput` and `ChargeForPackAnswer` (`paid`, `pending`,
  `needs_customer` with an `actionUrl`, `declined`, `no_payment_method`),
  idempotent on `purchaseId`; and `chargeWithoutCustomer` on
  `registerBillingProvider()`'s registration, read by config health without
  building the adapter (a built adapter that differs, or that declares the
  capability without `chargeForPack` and `fetchPayment`, fails to build).
  The Stripe adapter charges through an invoice paid off-session, so tax is
  calculated (see `.context/billing/prepaid-balances.md#stripes-mapping`).
- **`ProviderSubscription.currency`** (§144 t-1221): optional, lower-case
  ISO 4217. The Stripe adapter fills it; the webhook stores it on
  `OrgBillingSubscription.currency` (migration
  `20261207110000_ai_charge_meter`), and an org whose billing account has no
  currency yet buys packs in it when the app sells in it. A fork's adapter
  that leaves it out still compiles.
- **The prepaid ledger as a CSV** (§144 t-1222):
  `GET /api/v1/admin/billing/ledger/export?from=&to=[&orgId=]`, platform
  admin only and audited (`billing.ledger.export`), streams every ledger
  entry in a UTC range, for every org or one, with the lot each drew from or
  made (its amount, money value, currency, expiry and reference), how a call
  was priced, and a `unit` column. Text cells are made safe for a
  spreadsheet; amounts stay numbers. The spec's "Reading the ledger export"
  shows how to read amount owed, value used and value lapsed from it.

- **Charging for AI use: the seam** (§144 t-1215, t-1238). `setAiCharging()`
  turns charging for AI use on, from `initAppBilling()` in
  `lib/app/billing.ts`, in prepaid credits in the app's own unit (`unit`,
  required; `way` optional, its one value `prepaid_unit`), with the
  currencies packs may be sold in, the pricing rule and the exempt orgs; `registerPricingRule()`
  adds a rule of the app's own. Both are in the billing init gate's snapshot,
  so an init that throws leaves nothing chosen; read them with `aiCharging()`
  and `pricingRuleOf()` (`lib/billing/plans.ts`). Not called, nothing changes.
  The ships-empty test's `lib/app/billing.ts` row now also pins
  `aiCharging()` to `null` and no pricing rule: a fork that charges pins its
  own values there. See `.context/billing/prepaid-balances.md`.
- **Pricing a cost row** (§144 t-1215): `priceAiCall({ orgId, at, cost })` in `lib/billing/pricing-rules.ts` answers what an AI cost row
  is charged, in micros, under cost plus markup, per native token (with the
  fallback markup and the refusal) or the app's rule, with integer arithmetic
  only. `resolveOrgPricing(orgId, at)` in `lib/billing/price-book.ts` answers
  an org's version, tier, markup and own-key fee rate at any date. Nothing is
  debited yet (t-1216).
- **Price book and pricing terms routes** (§144 t-1215), platform admin only:
  `GET/POST /api/v1/admin/billing/price-book`,
  `GET/PATCH/DELETE /api/v1/admin/billing/price-book/[id]`,
  `POST /api/v1/admin/billing/price-book/[id]/publish`, and
  `GET/POST /api/v1/admin/orgs/[id]/pricing-terms`. Each write is audited and
  refused from a customer's org; every route answers `409 ai_charging_off`
  until the app charges for AI use.
- **Models `PriceBookVersion` and `OrgPricingTerm`** (§144 t-1215, migration
  `20261207090000_price_book`). A version is install-wide (global config); a
  database trigger refuses any change to a published one bar erasure clearing
  `publishedById`, and a partial unique index allows one draft (drift probes
  A15, A16). A term is org-owned and append-only. `PriceBookVersion` adds a
  `User` back-relation (`priceBookVersionsPublished`) and `OrgPricingTerm` an
  `Org` one (`pricingTerms`).
- **An org's prepaid balance** (§144 t-1216). `debitBalance(orgId, { activity,
  amountMicros, idempotencyKey, reason })` and `refundDebit(orgId, { entryId })`
  in `lib/billing/balance` debit the balance for anything else an app sells,
  idempotently, refused below the reserve; `mayStartWork(orgId)` answers
  whether new paid work may start, naming the limit reached first (the global
  or org monthly cap, then the balance); `withAdmittedWork(fn)` runs work that
  passed its check, so the balance never stops it part way. AI use is charged
  by the platform: `logCost` charges each cost row once, after it commits, and
  the `aiChargeSweep` job catches one it missed. Nothing changes until the app
  calls `setAiCharging()`.
- **`LogCostParams.activity`** (§144 t-1216): an optional key an app names a
  call by (`report_draft`), stored in the cost row's metadata and on the
  ledger entry that charges it.
- **Spend-cap code `balance_too_low`** (§144 t-1216): `SPEND_CAP_CODES.balance`,
  the gate's fourth cap, after the global and org caps and before a chat
  turn's hold. It refuses new work below the reserve; admitted work finishes.
  In the user-facing error registry as "Balance Too Low".
- **Spend-cap code `model_unrated`** (§144 t-1224): `SPEND_CAP_CODES.unrated`.
  Under per native token with no fallback markup, a call on the platform's
  key on a model the org's price list version has no rate for is refused
  before the vendor call, inside admitted work too, after the monthly caps
  and before the balance. `spendCapRefusal()` and `assertWithinSpendCaps()`
  take an optional `model`, which the provider manager passes for every
  gated method that names one; a call with none is not checked. Own-key and
  local calls, a fallback markup and other rules are unaffected.
  In the user-facing error registry as "Model Not Priced".
- **Config-health check `ai_charging_sweep_failing`** (§144 t-1224, critical):
  an org whose AI charge sweep has failed for 24 hours or more, read from
  `OrgBillingAccount.chargeSweepFailingSince` (migration
  `20261207140000_charge_sweep_failure`), set on the first failed run and
  cleared by the next that succeeds; `failingChargeSweeps()` in
  `lib/billing/balance/charge.ts` lists them by id and name. (Changed by
  t-1233, under Changed below: the warning now comes at an hour.)
- **Balance routes** (§144 t-1216): `GET /api/v1/admin/orgs/[id]/balance` and
  `POST …/balance/grants`, `…/balance/adjustments` and
  `…/balance/offline-purchases` (platform admin only, from the install org,
  each audited); `GET /api/v1/orgs/[id]/billing/balance` (the org's OWNER and
  ADMIN; never cost, markup or `microsPerUsd`). 409 `ai_charging_off` at rest.
- **Models `OrgBillingAccount`, `BillingLot` and `BillingLedgerEntry`** (§144
  t-1216, migration `20261207100000_billing_ledger`). The account cascades
  with its org; lots and entries are financial records, `onDelete: SetNull`,
  kept when the org is erased and listed in `BACKFILL_EXEMPTIONS`. A trigger
  makes the ledger append-only (drift probe A17). `Org` gains
  `billingAccount`, `billingLots` and `billingLedgerEntries`;
  `PriceBookVersion` gains `billingLots` and `billingEntries`. Three
  maintenance jobs are appended: `aiChargeSweep`, `balanceExpiry` and
  `financialRecordRetention`.
- **Prepaid balances on screen, and what an org is shown** (§144 t-1219).
  `setAiCharging()` takes `display` (`AiChargingDisplayDefinition`:
  `showWorth`, `showGrantReason`, `lowBalanceMicros`, `sections`), checked
  and frozen; read with `displayOf()`; with none declared everything shows,
  and "low" starts at twice the reserve. The four pieces of the org's
  billing page are components a fork can place on a page of its own
  (`PrepaidBalanceCard`, `PrepaidPacksSection`, `PrepaidTopUpSection` and
  `PrepaidActivitySection`, in
  `components/admin/billing/prepaid/`). `GET /api/v1/orgs/[id]/billing/balance`
  adds `belowReserve`, `lowBalanceMicros`, `sections`, `worth` (left out
  when turned off), `packs`, each entry's `source`, a grant's `reason` and
  `mayChange`. `GET …/billing/top-up` adds `mayChange` and `agreedBy`, and
  now answers the org's ADMIN read-only (`PUT` and `DELETE` stay owner-only);
  its `terms` no longer carry `priceBookVersionId`. The staff
  `GET /api/v1/admin/orgs/[id]/balance` takes `group=`, adds `worth`, the
  reserve and each entry's `costUsd`. Neither balance read carries a `way`.

### Removed

- **`FINANCIAL_RECORD_RETENTION_YEARS`** (`lib/billing/balance/expiry.ts`, §144 t-1230): the period is the app's; read `financialRecordRetentionYears()` (`lib/billing/plans.ts`), seven years by default (`DEFAULT_FINANCIAL_RECORD_RETENTION_YEARS`).
- **`SWEEP_FAILING_ALERT_MS`** (`lib/billing/balance/charge.ts`, §144 t-1233): the warning level is the app's `waitingChargeAlertMinutes`; read `waitingChargeAlertMsOf()` (`lib/billing/ai-charging.ts`), an hour by default.

### Changed

- **`withAuth` refuses a key holding only fork scopes on a route that declares
  no `scope`** (#1255, t-1267). Such a key was minted for one narrow job but
  reached every core route that asks for no scope, as its owner; it now gets a
  403 there. Keys holding any core scope (alone or beside a fork one), `admin`
  keys and browser sessions are unchanged. **Upgrading:** a fork route that
  takes its own fork-scoped key without declaring it must now say
  `withAuth(handler, { scope: '<yours>' })`, and a fork-scoped key that also
  calls core routes needs a core scope as well. **If you wrap `withAuth` and
  check the key's scope yourself**, pass the scope to `withAuth` too: it now
  refuses the key before your check runs. A key with the wrong scope then gets
  `withAuth`'s 403 (code `FORBIDDEN`), not your wrapper's own. New helper
  `holdsCoreScope()` in `lib/auth/api-key-scopes.ts`.
- **The admin pages are built from the page parts.** Overview, Users, a user,
  Logs, Feature flags, Organisations, an organisation, Subdomains, Members,
  Options, AI keys, Support access, Domains, Billing, Waitlist and Roles and
  access no longer draw a heading under the header strip, and their content
  sits in cards on a tinted canvas (`bg-canvas` on the admin `<main>`). A
  fork's test that finds one of these pages by its `<h1>` needs another
  anchor. The header strip names a user's and an organisation's page, which
  showed the raw id before, and Billing, Domains and Subdomains, which read
  "Admin" (new English-only key `englishOnly.shell.breadcrumbs.subdomains`). The catalogue keeps the page-title strings
  (`admin.billing.titleFor` and the like) for forks that read them, but
  Sunrise's pages no longer show them, so rewording one changes nothing on
  those pages.
- **The AI orchestration and price list pages are built from the page parts**
  (t-1260). They no longer draw a heading or a breadcrumb of their own under
  the header strip; their lists sit in table cards and their forms, tabs and
  sections in cards. The header strip names every Sunrise admin segment (a
  test fails on one it cannot name) and each record page's record, and
  shows a folder with no page of its own as text rather than a link to a
  404 (Sunrise's are listed in `PAGELESS_ROUTES` in
  `components/admin/admin-header.tsx`; a fork's own still link). The
  price list's status badges and the draft's Save and Publish buttons move
  into the page header, and its two title strings
  (`englishOnly.staff.priceBook.editor.title` and `.published.title`) are
  gone. A fork's test that finds one of these pages by its `<h1>` needs
  another anchor.
- **The users table has no ⋯ row menu.** Each row shows Edit as a link button
  and Delete as a button; View Profile went, as the name already links to the
  profile. The Invite User button moved from the tabs row to the Users page
  header.
- **ⓘ only opens help** (sunrise#1444): the decorative Info icons on the logs
  viewer, the feature-flag list, the system information card and the system
  capability note are gone. See `.context/ui/contextual-help.md`.
- **§132 vector columns hold any width; search filters by model** (t-1251): `ai_knowledge_chunk.embedding` and `ai_message_embedding.embedding` are plain `vector` (migration `20261216100000_embedding_width_free_columns`). The single HNSW index per table (`idx_knowledge_embedding`, `idx_message_embedding`) is replaced by one partial expression index per width, `idx_knowledge_embedding_<N>` / `idx_message_embedding_<N>` for 768, 1024 and 1536; a CHECK on each table keeps `embeddingDimension` equal to the vector's width, so a raw writer must record it (the migration fills it in for older rows). Knowledge and conversation search read only rows of the model in use at its width (rows with no recorded model count as it). New in `lib/orchestration/knowledge/embedding-dimensions.ts`: `assertSearchableEmbeddingModel()`, which refuses a width with no index with `EmbeddingWidthNotIndexedError`, `isEmbeddingWidthSupported()`, `embeddingSearchSql()`, `assertQueryEmbeddingMatches()`, `CORE_EMBEDDING_INDEX_WIDTHS` and the index-name helpers; `assertStoredVectorDimensions()` is unchanged. `searchConversationEmbeddings()` takes a required `model` (`{ modelId, dimensions }`, as `embedText` reports them). `npm run embeddings:reset` no longer resizes columns or rebuilds indexes; it only empties the three tables, and is still the step after a change of model until the switch re-embeds (§132 t-1252). An app indexes another width by recipe in its own migration (`.context/orchestration/knowledge.md`, "Adding an index for another width"); widths above 2,000 are refused. **Upgrading:** the migration builds six HNSW indexes over every stored vector in one transaction that holds both tables, reads included, until it commits — about 190 s per 20,000 vectors of 1536 at the default 64MB `maintenance_work_mem` (1.2 s on the seeded database). Plan a window on a large store, and raise `maintenance_work_mem` for the session that migrates. An install whose columns `embeddings:reset` sized to a width other than 768, 1024 or 1536 (say a 384-wide local model) keeps its vectors but has no index for them, so search refuses that model until its app adds the index by the recipe: check with `SELECT DISTINCT "embeddingDimension" FROM ai_knowledge_chunk`, and ship the index migration with the upgrade.
- **Privacy adapters: a jurisdiction is checked at registration, outside services' ids are unique, and outside services need an org's approval** (§128 t-1247). A detector's or classifier's `jurisdiction` is normalised (trimmed, upper-cased) and one that is not a short code now throws; an `external` adapter's id may not also be another kind's id. Either, inside `initAppPrivacyAdapters()`, refuses every call until fixed. `AdapterFailureReason` gains `not_approved`; `ClassificationResult` gains `notApproved`; `orgProviderPolicyScope()` takes an optional org id; `writeOrgProviderPolicy()` takes only `approved` and `jurisdictions` and keeps the stored `privacyServices`. At `TENANCY_MODE=multi` an `external` adapter an org has not approved is no longer called for it (see Added).
- **The financial-record retention job deletes nothing while the app's billing init has failed, and logs every run** (§144 t-1230). `pruneDetachedFinancialRecords()` stops and logs an error when `billingPlansFailed()`, rather than prune by a default that may be shorter than the app declared; each run logs `retentionYears`, the `cutoff` and how many entries, lots and payments it deleted. Its answer's type is now named `FinancialRecordPruneResult`.

- **`ai_charging_sweep_failing` warns after an hour and stays until no charge waits** (§144 t-1233). It lists an org while a `FailedAiCharge` has waited the app's level (an hour by default; it was 24 hours), whatever the org's status or exemption, and no longer clears because a run had no new failure; or while the org's sweep runs have failed as a whole that long. `OrgBillingAccount.chargeSweepFailingSince` now means only the latter: set by a run that throws before it can try its rows, cleared by a run that completes, and no longer set by a row's own failure. `failingChargeSweeps()` keeps its name and answer shape.

- **Automatic top-up no longer charges a pack whose price rose above the price agreed** (§144 t-1229). Under the default `topUpPriceRise: 'pause'`, the job compares the pack's price in the price list in force for the org, in the consent's currency and before tax, with the open `TopUpConsent.priceMinor`: higher charges nothing, writes no payment, pauses top-up (`topUpPriceRoseAt`) and emails, once, everyone told of top-ups (the OWNERs and whoever the app's who-may-buy answer admits, t-1234); only agreeing to the terms again resumes it, and a pack bought does not. Until now it charged whatever the pack cost. The default terms no longer promise notice before a new price applies, which nothing sent; an app whose own wording promises notice sends it itself. Declare `topUpPriceRise: 'charge'` to keep charging the price in force.
- **Automatic top-up pauses when its pack is withdrawn or its price starts adding tax, and stops emailing members awaiting erasure** (§144 t-1241). A pack that has left the price list in force, or is listed with no price in the consent's currency (under `charge`, the currency charged), now pauses top-up once under any `topUpPriceRise` rule (`topUpPriceRoseAt`, lifted by agreeing to new terms; under `charge`, also by the pack going back on sale, charged at its price as that rule agreed) and emails everyone told, instead of logging an error every tick and telling nobody. Under `pause`, a price that switches from including tax to plus tax at the same or a higher listed amount is a rise; the consent's tax treatment is read from the published version it was agreed from (no migration). `TopUpStoppedReason` gains `price_tax`, `pack_withdrawn` and `pack_no_price`, and `TopUpStoppedEmail` an optional `currencyCode`; `TopUpView.priceRise` gains `cause` (`price`, `tax`, `withdrawn`, `no_price`) and `packLabel`, and its state is `price_rose` for a withdrawn pack whatever the rule. A member whose account erasure is requested is left out of both member queries behind top-up's emails. New catalogue keys under `admin.billing.prepaid.topUp` (`state.priceTax`, `state.packWithdrawn`, `state.packNoPrice` and their `…Viewer` forms, `state.choosePack`, `tag.price_tax`, `tag.pack_gone`) and new branches in `emails.topUpStopped`.
- **The billing page shows the currency pause at once, and a month's top-ups are counted in one currency** (§144 t-1246, owner ruling). `topUpView()` answers `state: 'price_rose'` with `priceRise.cause: 'currency'` as soon as the org's billing currency differs from the open consent's and top-up is on, before the job has written the pause, under either `topUpPriceRise` rule; until the job writes it, `TopUpView.priceRise.pausedAt` is `null` (its type is now `Date | null`), so a fork that formats it needs the null case. New catalogue keys `admin.billing.prepaid.topUp.state.currencyChangedNotYet` and `currencyChangedNotYetViewer`, the wording with no date. `monthTopUpsMinor()` takes the currency to count in (required): the job's maximum check and `TopUpView.month.chargedMinor` count only top-ups in the open consent's currency, so a currency change starts the month's count again (top-ups this month in a currency the org returns to count again); nothing is converted. `TopUpView.month` gains `currency`, the one the maximum and the count are in (the open consent's, else the org's), which the billing page and the staff org page format them in. Agreeing to terms in another currency than the newest consent's, open or ended, clears the month's maximum notice (`topUpMaximumNotifiedAt`), so those told can be told again in it. The staff org page's top-up line names a currency pause (new key `englishOnly.staff.orgAi.balance.topUp.state.currency_changed`) and gives the maximum in the currency agreed. No migration.
- **Automatic top-up pauses when the org's billing currency is not the one its terms were agreed in** (§144 t-1245, owner ruling). An org whose account currency is set and differs from the open consent's (staff changed it after agreeing) is now paused once under either `topUpPriceRise` rule (`topUpPriceRoseAt`, no migration) and everyone told is emailed, instead of being charged in the new currency under `charge` past a monthly maximum agreed in another, or paused with no email under `pause`. Agreeing to the terms again, in the new currency, lifts it. `TopUpStoppedReason` gains `currency_changed` (catalogue keys under `emails.topUpStopped`), and `TopUpView.priceRise.cause` gains `'currency'` (with `priceRise.currency` the one agreed in and the view's `currency` the org's now); a fork that switches over either needs the new case.

### Fixed

- **The request ID now reaches the app** (t-1268): `proxy.ts` returned the ID it
  made in the response but did not pass it on, so each logger in a request made
  up its own. All lines from one request now share the ID in the response's
  `x-request-id` header.
- **An erased org's top-up consents are deleted with its other financial records** (§144 t-1236). The `financialRecordRetention` job (`pruneDetachedFinancialRecords()`, `lib/billing/balance/expiry.ts`) also deletes detached `TopUpConsent` rows once the app's retention period has passed since each ended (since it was agreed, for one with no end); until now they were kept for good. A live org's consents are never touched, and a run after a failed billing init deletes none. `FinancialRecordPruneResult` gains `consentsDeleted`, and the run's log line carries it.
- **AI use made while an org was exempt, or before the app turned charging on, is never charged** (§144 t-1235). Until now the sweep charged an exemption's last day when it ended, and the hour before the deploy that turned charging on. `AiCostLog` gains `chargeable` (migration `20261212100000_exempt_use_never_charged`, `false` on every existing row but those whose charge already waits as a `FailedAiCharge`), set by `logCost` in the row's own insert from the new `chargeableAtCall(orgId)` (`lib/billing/balance/charge.ts`): a way to charge is chosen and the org is not exempt. `aiChargeSweep` selects only chargeable rows, and `chargeCostRow` charges a row by its mark without asking `exempt()` again, so a call made while the org was charged stays owed through a later exemption (a row whose inline charge never ran and that no failure record holds is still bounded by the sweep's day). `priceAiCall()` and `priceUnder()` take an optional `askExempt` (default `true`). A row a fork writes to `ai_cost_log` without `logCost` is never charged unless it sets `chargeable`. `SWEEP_MAX_LOOKBACK_MS` stays, as a bound on the sweep's scan only.
- **AI use made while a process's billing setup was broken is charged once it is fixed, unless the org is exempt** (§144 t-1240). Until now such calls were marked not chargeable and never charged. `AiCostLog.chargeable` is now nullable (migration `20261213120000_chargeable_unknown`, with the partial index `ai_cost_log_chargeable_unknown`): `chargeableAtCall()` answers `null`, not known, when billing init failed in the process or reading the app's charging threw (its return type is now `boolean | null`; an app that does not charge for AI use still gets `false`). A new system maintenance job `aiChargeSettle` (every tick, appended to `PLATFORM_JOBS`; `settleUnknownCharges()` in `lib/billing/balance/settle-unknown.ts`, `settleUnknownCostRow()` in `charge.ts`) decides those rows in a healthy process by the app's `exempt()` then, whatever their age, and charges the chargeable ones once.

## [0.24.0] — 2026-12-05

> **Alpha release.** Thirty-second tagged Sunrise release. **MINOR bump**: new
> fork seams and two changed signatures, no migration. Most of it lets an app
> change how the admin console reads to its own users without editing a core
> file:
>
> - **Call the tenant what the app calls it.** Every admin string that names
>   the organisation, staff pages and API refusals included, is now in the
>   catalogue, so `overridePlatformMessages()` rewords it.
> - **The access explainer:** draw `/admin/access` with a view of the app's
>   own, and open pages of the app's own to every admin viewer, as core's
>   `/admin/access` is.
> - **The admin sidebar:** pin pages, such as the app's Home, above every
>   group with no heading, and rename or leave out the "Back to" link per
>   viewer.
> - **Org erasure:** a system job erases an org as itself rather than under a
>   made-up user id, and every org erasure is audited inside `eraseOrg()`.
> - **The theme hook** says whether the visitor picked a theme, and can return
>   them to following the device.
>
> Fixes worth knowing about: a theme pick survives a light/dark switch when
> the browser blocks storage; queries on one database connection run one at
> a time, which stops the `pg` warning at `TENANCY_MODE=multi` and gets ready
> for `pg@9`; and the access explainer leaves out the waitlist page when the
> app has no waitlist.
>
> Measured against `v0.23.0`: 8 PRs merged, no direct commits, 9 issues
> closed as fixed; the suite is 1,768 files and 37,648 tests.
>
> ## What a fork has to do
>
> **No migration, no reseed, no dependency change, no env var change.** Keep
> your own `version` in `package.json` and the lockfile if you set one.
>
> **One new fork-owned scaffold** ships empty: `lib/app/access-explainer-view.ts`.
> Take it as it is, or move a view you drew by editing
> `app/admin/access/page.tsx` into it.
>
> **Code a build will catch:**
>
> - `eraseOrg({ orgId, actorUserId })` is now
>   `eraseOrg({ orgId, actor: { kind: 'user', userId } })`, or
>   `actor: { kind: 'system', name }` for a job with no user.
> - `AccessExplainerViewProps` now requires `searchParams`.
> - `CONFIDENTIAL_MOVED_NOTES` is gone; call `confidentialMovedNote(movedTo)`.
>
> **Conflicts to expect,** if you edited them:
>
> - `app/admin/access/page.tsx`: move your view into
>   `lib/app/access-explainer-view.ts` and take Sunrise's page.
> - `app/admin/layout.tsx`, `components/admin/admin-sidebar.tsx` and
>   `components/admin/admin-tier-gate.tsx`, which now pass the every-viewer
>   page list. A page you opened to every viewer by editing them belongs in
>   `registerEveryViewerAdminPage()`; a link hidden with CSS, in
>   `registerNavBackLabel()`; a Home forced to the top, in the arrangement's
>   `pinned`. Take Sunrise's versions.
> - Staff pages, `components/admin/orgs/*`, Subdomains and the API refusals
>   that named the organisation: reword through the catalogue instead.
> - `lib/i18n/messages/en.json` gains 183 keys, all under the new
>   `englishOnly` namespace.
> - `hooks/use-theme.tsx`, if you added `choice` or `clearTheme` yourself.
> - `lib/db/client.ts`, whose pool is now built through
>   `serializeCheckedOutQueries()`. Keep that wrap if you build your own pool.
>
> **Changes a build will not catch:**
>
> - `eraseOrg()` writes the `org.erase` audit row itself. Drop any row you
>   write after it, or each erasure is recorded twice. A `user` actor whose
>   user does not exist is refused before anything is touched.
> - The `englishOnly` keys stay English under every locale, as §138 keeps
>   staff pages and API text; a registered locale is not warned it lacks
>   them, and there is nothing new to translate.

### Added

- **A fork can open an admin page of its own to every admin viewer (t-1205,
  #1456).** New `registerEveryViewerAdminPage(pattern)` in
  `lib/auth/admin-tier.ts`, called from `initAppOrgTierAdminPages()`, lists a
  page beside core's `/admin/access`: a platform admin, an org's OWNER/ADMIN
  and every named-tier holder open it. It refuses what
  `registerOrgTierAdminPage()` refuses, and each registrar refuses a pattern
  the other already names. `EVERY_VIEWER_ADMIN_PAGES` stays core's and frozen;
  `everyViewerAdminPages()` (`lib/auth/org-tier-admin-pages.ts`) is core's list
  then the fork's. The admin layout hands it to `AdminTierGate` and
  `AdminSidebar` as the new optional `everyViewerPages` prop (default: core's
  list). `isEveryViewerAdminPage()` and `reachesAdminPage()` take it as a new
  optional last argument, defaulting to what this realm registered (core's and
  the fork's on the server, core's alone in the browser), so a client caller
  should pass the list the layout read; `sectionsForViewer()` takes it too,
  defaulting to core's. `orgAdminLandingProblem()` and
  `namedTierLandingProblem()` take it (default none), so an org admin or a
  named tier may land on such a page, and the roster check accepts that and a
  nav item over such a page whatever tier it names. With nothing registered
  the console is unchanged.
- **An app can rename or leave out the admin sidebar's "Back to" link, per
  viewer (t-1204, #1455).** New `registerNavBackLabel()` / `getNavBackLabel()`
  in `lib/admin-nav/registry.ts`, with `NavViewer` (`platform`, `multiTenant`)
  and `NavBackLabel`. The function returns the destination's name, `null` for
  the platform's own, or `false` for no link in the expanded sidebar, the
  collapsed rail and the phone menu. Where the link goes does not change. With
  none registered the sidebar is unchanged.
- **An app's nav arrangement can pin pages above every group, with no
  heading (t-1203, #1454).** `NavArrangement` gains `pinned`: hrefs drawn
  first in the admin sidebar, in the collapsed rail, the phone menu and Go to,
  so an app's Home can sit alone at the top. A pinned page the viewer may not
  open is skipped, one also in `omit` is drawn nowhere, and a pinned page is
  not drawn again by a group or in its own section. With no `pinned` the
  sidebar is unchanged. `ShownNavSection` and `PINNED_NAV_SECTION_KEY` are
  exported from `components/admin/admin-sidebar.tsx`, since
  `arrangeNavSections()` now returns the pinned pages' section marked
  `untitled`.
- **A fork can draw the access explainer with a view of its own (t-1200,
  #1437).** New scaffold `lib/app/access-explainer-view.ts`, which ships
  `appAccessExplainerView = null`. Set it to a component and `/admin/access`
  draws the loaded response with it in place of `AccessExplainerView`, so a
  client org's admins can read their access by area or package rather than by
  route. The page still loads and checks `GET /api/v1/admin/access`, and
  keeps its heading and its failure message. The view receives
  `AccessExplainerViewProps`, now with `searchParams` beside `explainer` and
  `orgName`; that type and `AccessExplainerViewComponent` are exported from
  `components/admin/access-explainer/access-explainer-view.tsx`. A fork that
  edited `app/admin/access/page.tsx` to render its own view can move that view
  here and drop the edit.

- **A fork can reword the tenant on staff pages, the orchestration console and
  in API refusals (t-1199, #1450).** Every admin string that names the tenant
  ("organisation", "this org", "org-wide") is now in the catalogue, so
  `overridePlatformMessages('en', …)` in `lib/app/messages.ts` rewords it
  without editing a Sunrise file. Those that §138 keeps in English are under a
  new top-level `englishOnly` namespace in `lib/i18n/messages/en.json`
  (`englishOnly.shell`, `.staff`, `.orchestration`, `.api`): the
  pseudo-locale copies it through unchanged, so those screens still read as
  English under `en-XA`, and a registered locale is not warned it lacks them.
  Code with no request formats them with `englishOnlyTranslator(namespace)`
  (`lib/i18n/english-only.ts`), used by the switch, meter and subdomain
  refusals and the chat handler. `getUserFacingError(code, words?)` takes an
  optional translator for a message that names the tenant.
  `ENGLISH_ONLY_NAMESPACE` is exported from `lib/i18n/tags.ts`. Sunrise's
  English is unchanged; `tests/unit/lib/i18n/tenant-words.test.ts` fails on a
  new hard-coded one. See `.context/ui/i18n.md`.
- **`useTheme()` says whether the visitor picked a theme, and can return
  them to following the device (t-1183, #1207).** The context from
  `hooks/use-theme.tsx` gains `choice` (the visitor's pick, or `null` while
  the device decides) and `clearTheme()`, so a settings control can offer
  "follow my device" without touching `localStorage`. `theme` and
  `setTheme()` are unchanged. A fork that added these to its copy of the hook
  can take Sunrise's.

### Changed

- **`AccessExplainerViewProps` now requires `searchParams` (t-1200, #1437).**
  It is the contract of the new access-explainer view seam, so the page passes
  it to every view. `AccessExplainerView` itself still takes only `explainer`
  and `orgName`, so rendering it directly is unchanged; code that builds a
  whole `AccessExplainerViewProps` object adds
  `searchParams: {}` (or the page's own).

- **`eraseOrg()` takes an `actor` instead of `actorUserId`, and audits every
  org erasure itself (t-1202, #1368).** `EraseOrgParams.actorUserId: string`
  is replaced by `actor: OrgErasureActor`: `{ kind: 'user', userId, clientIp? }`
  for a person, or `{ kind: 'system', name }` for a job with no user, so a
  system job no longer passes a made-up user id. Inside its transaction,
  `eraseOrg` now writes one `org.erase` admin audit row
  (`ORG_ERASE_AUDIT_ACTION`): `userId` is the user, or `null` for a system
  actor, whose name is in `metadata.systemActor`. A refused or rolled-back
  erasure writes none. **Forks:** change each call from
  `{ orgId, actorUserId }` to `{ orgId, actor: { kind: 'user', userId } }`, or
  to a `system` actor for a job. A fork that passed a string that is not a
  user id must use a `system` actor: a `user` actor whose user does not exist
  is now refused before anything is touched, the payment provider included,
  since the row's `userId` is a foreign key. The log lines keep
  `actorUserId` for a user and add `systemActor` for a job. Drop any `org.erase` row you write
  yourself after `eraseOrg`, or each erasure is recorded twice.

### Removed

- **The `CONFIDENTIAL_MOVED_NOTES` export of
  `lib/orchestration/chat/streaming-handler.ts`** (#1450). Use
  `confidentialMovedNote(movedTo)` instead, which reads the note from the
  catalogue when it is sent, so an app's override reaches it. The words are
  unchanged. A fork that imported the constant needs the function.

### Fixed

- **The access explainer leaves out the waitlist page when the app has no
  waitlist (t-1197, #1445).** `buildAccessExplainer()`, and so
  `GET /api/v1/admin/access` and `/admin/access`, listed `/admin/waitlist` and
  a Waitlist area to org owners and admins whatever the waitlist config said,
  though the page answers 404 with no config. The page, and the area when no
  other page is in it, are now left out while `isWaitlistEnabled()` is false,
  as `/admin/billing` already is with billing off.
- **A theme pick survives a light/dark switch when the browser blocks
  storage (t-1183, #1207).** The pick was dropped at the device's next switch,
  because the hook read storage back and found nothing. A tab whose write
  failed now keeps its pick for the page view; while writes work, storage
  still decides, so another tab's later pick is still picked up.
- **Queries on one checked-out database connection run one at a time
  (t-1206, #1438).** At `TENANCY_MODE=multi` a read with sibling relation
  includes sent its queries to one `pg` client together, which `pg@8` warns
  about and `pg@9` will refuse. The pool in `lib/db/client.ts` is now built
  through `serializeCheckedOutQueries()` (`lib/db/serial-connection.ts`), so a
  client checked out for a transaction starts each query after the last one
  settles, in the order asked. The database sees the same queries in the same
  order.

## [0.23.0] — 2026-12-04

> **Alpha release.** Thirty-first tagged Sunrise release. **MINOR bump**: new
> fork seams, new public API, one migration and one changed signature. Most of
> it lets an app change a core page without editing a core file:
>
> - **The admin console:** regroup the sidebar, core's pages included, and
>   leave out core pages the app has replaced; add a banner to every admin
>   page. The sidebar also remembers being collapsed, gains a phone layout,
>   and has a Go to filter.
> - **Search engines:** keep the app's pages out of `robots.txt` and add its
>   own to the sitemap.
> - **The footer's attribution line** can carry a link.
> - **Erasure:** a fork declares the columns its own erasure hook scrubs, and
>   the stale-writer test holds their writers to account as it does
>   Sunrise's.
> - **An org's admin can list and withdraw** their org's pending invitations.
> - **Seeds publish workflows through the version service**, and a reseed no
>   longer adds a version when nothing changed.
>
> Fixes worth knowing about: a server page's call to its own API is
> rate-limited per visitor, not as the server; an evaluation result keeps
> the case it was scored against; a webhook subscription delivery whose
> process died before its first attempt is now sent; one org's event hooks
> and retries no longer reach another org's; publishing checks each step's
> settings; an agent step that runs out of tool calls fails instead of
> passing on empty output; Anthropic models are called under the ids the
> API accepts; and shared links unfurl against the configured app URL.
>
> Measured against `v0.22.1`: 25 PRs merged, no direct commits, 27 issues
> closed as fixed; the suite is 1,764 files and 37,531 tests.
>
> ## What a fork has to do
>
> **Run the migration** (`npm run db:migrate:deploy`):
> `20261203090000_eval_result_scored_case`, which adds a nullable
> `scoredCase` column to `AiEvaluationCaseResult` and fills it for existing
> rows where an exact copy exists. Timestamp any migration of your own after
> `20261203090000`.
>
> **Run `npm run db:seed`.** The model-auditor seed and the
> `tpl-autonomous-research` template changed; the reseed adds no workflow
> version unless the template did. A seed of your own that writes
> `AiWorkflowVersion` rows itself should call `publishVersion()` instead.
>
> **Run `npm install`.** `package.json` now asks for `dompurify` `^3.5.1`,
> and the lockfile moves `ws` to 8.23.1 (see Security below). If you resolve a
> lockfile conflict by keeping your own, run `npm install` after it so the
> new `dompurify` floor takes effect. No env var changes. Keep your own
> `version` in `package.json` and the lockfile if you set one.
>
> **Three new fork-owned scaffolds** ship empty: `lib/app/admin-banners.ts`,
> `lib/app/robots.ts` and `lib/app/sitemap.ts`. Take them as they are.
>
> **Code a build will catch:** `loadScoredCases()` now takes
> `(results, runs, datasetWhere)` and keys its answer by result id; a caller
> passing case ids must pass the result rows and their runs.
>
> **Conflicts to expect,** if you edited them:
>
> - `app/sitemap.ts` is now `async`. Move your entries into
>   `appSitemapEntries()` in `lib/app/sitemap.ts`, and your `Disallow` paths
>   in `app/robots.ts` into `appDisallowedPaths`, then take Sunrise's files.
> - `app/admin/layout.tsx` and `components/admin/admin-sidebar.tsx` were
>   changed substantially. A banner you added to the layout belongs in
>   `appAdminBanners`; a regrouping of the sidebar belongs in
>   `registerNavArrangement()`. Take Sunrise's versions.
> - `app/layout.tsx` now sets `metadataBase` from `NEXT_PUBLIC_APP_URL`. Drop
>   your own `metadataBase` edit, or set it in `brandRootMetadata`.
> - The footers draw the attribution line through one component. If
>   `footerCopyright` becomes a list of parts, annotate it `FooterCopyright`.
>
> **Changes a build will not catch:**
>
> - An `agent_call` step still calling tools at `maxToolIterations` now fails
>   with `agent_call_tool_loop_cap`. A workflow that relied on the old output
>   should raise the cap or set an error strategy on the step.
> - Publish and rollback refuse a step whose settings its executor would
>   refuse. A stored workflow keeps running its published version, but its
>   next publish fails until the setting is fixed.
> - `constraintExists` is now held to `current_schema()` and fails when the
>   name is on more than one table there. Move such a probe to
>   `tableConstraintExists`.
> - If you declare columns with `registerScrubbedColumns()`, the stale-writer
>   test may name writers of them you have not declared.
> - A webhook subscription row is written `pending` with a `nextRetryAt`
>   lease. Code that reads `nextRetryAt` as "failed and will retry" should
>   check `status` as well. Delivery is at least once, so receivers should
>   tolerate a repeat.
> - The admin sidebar adds six strings under `admin.shell` in
>   `lib/i18n/messages/en.json`. An app shipping another language should
>   translate them.

### Security

- **Two dependency advisories cleared (t-1194).**
  `dompurify` 3.4.18 → 3.5.1, now the floor in `package.json`, fixes a `SAFE_FOR_TEMPLATES` bypass where a nested
  `<form>` lets a template expression reassemble when sanitized output is
  reparsed ([GHSA-hrxw-jjj6-2g2j](https://github.com/advisories/GHSA-hrxw-jjj6-2g2j),
  high). Sunrise does not set `SAFE_FOR_TEMPLATES`; `dompurify` is used by
  `lib/security/sanitize.ts` and under `mermaid`. `ws` 8.21.2 → 8.23.1 fixes
  memory exhaustion through unbounded automatic pong responses
  ([GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr),
  high); it sits under `openai`, `react-email`'s preview server
  (`socket.io-adapter`) and the test DOMs (`jsdom`, `happy-dom`). `npm audit`
  reports no vulnerabilities after the update.

### Added

- **The signed self-call IP, for code that checks or makes one (t-1181, #967).**
  `lib/security/ip.ts` exports `SELF_CALL_IP_HEADER` (`x-sunrise-client-ip`),
  `signSelfCallIP(ip)` and `verifySelfCallIP(value)`. `serverFetch` and
  `getClientIP` already use them; an app needs them only to make its own
  server-to-self call outside `serverFetch`, or to tell a verified self-call
  from a direct request.

- **An app can leave a core page out of its admin sidebar (t-1179, #1420).**
  `NavArrangement` in `lib/admin-nav/registry.ts` takes an optional `omit`
  list of hrefs: core pages the app has replaced with its own. An omitted page
  is drawn nowhere in the sidebar or its Go to filter, even where a group names
  it; the page and its routes still open, for whoever could open them before.
  A page the arrangement neither places nor omits still shows in its own
  section, and no `omit` leaves the sidebar as it was.

- **A drift probe held to its table (t-1178, #1288).**
  `tableConstraintExists(table, name, definition?)` in
  `lib/db/drift-probes.ts` looks a constraint up on its own table in
  `current_schema()`, and holds it to the exact `pg_get_constraintdef` text
  (a trailing ` NOT VALID` accepted) or, with `{ contains }`, a substring.
  Use it for new constraint probes in `lib/app/db-drift.ts`; Sunrise's own
  CHECK probes now use it with exact definitions.
- **A fork can declare the columns its own erasure hook scrubs (t-1175,
  #1384).** `registerScrubbedColumns({ model, table, columns })` in
  `lib/privacy/erasure-hooks.ts`, called from `initAppErasureHooks()`, with
  `getAppScrubbedColumns()` to read them. The stale-writer test
  (`tests/unit/lib/privacy/stale-writers.test.ts`) now scans for writers of
  those columns beside Sunrise's `SCRUBBED_COLUMNS` and holds each to a
  `registerStaleWriter()` declaration, and accepts a fork writer of a fork
  model; a fork whose `scrubInTransaction` rewrites its own columns in place
  should declare them, and may then see the test name writers it has not
  declared. Registering a model defined in a Sunrise schema file, or one
  with no `@@map`, fails the test; registering a model twice (a framework
  and its leaf) merges the columns.
- **An org's admin can list and withdraw their org's pending invitations
  (t-1172, #1414).** `GET /api/v1/orgs/[id]/invitations` lists the org's own
  unexpired invitations (email, name, `orgRole`, `tiers`, `invitedBy`,
  `invitedAt`, `expiresAt`); `DELETE /api/v1/orgs/[id]/invitations/[email]`
  withdraws one and writes an `invitation.withdraw` audit row. Same admission
  as the members routes, browser session only. Platform invitations into the
  org are neither listed nor withdrawable here, and an `OWNER` invitation
  needs owner standing to withdraw. New: `withdrawInvitation()` in
  `lib/tenancy/lifecycle.ts` with the `INVITATION_NOT_FOUND` (404) code, and
  `listOrgInvitations()`, `orgInvitationsFor()` and `deleteInvitationsById()`
  in `lib/utils/invitation-token.ts`.
- **Robots and sitemap seams (t-1163, #683).** Two fork-owned scaffolds, both
  empty. `lib/app/robots.ts` exports `appDisallowedPaths`, which
  `app/robots.ts` adds to `Disallow` after Sunrise's own (dropping `/` alone
  and non-paths). `lib/app/sitemap.ts` exports `appSitemapEntries()`, an async
  contributor `app/sitemap.ts` awaits and appends after Sunrise's public pages
  (`AppSitemapEntry` in `lib/seo/sitemap-entry.ts`, path-based); a throw or
  rejection is logged and the sitemap still serves Sunrise's pages.
  `app/sitemap.ts` is now `async`, so a fork carrying an edit to it will
  conflict once.

- **Admin banners without editing the admin layout (t-1159, #1360).** A new
  fork-owned scaffold, `lib/app/admin-banners.ts`, exports `appAdminBanners`:
  a list of `AdminBanner` (`{ id, render }`, from `lib/admin-banners/types.ts`)
  that the admin layout draws under the header on every admin page, in order.
  It ships empty, and then the admin pages are unchanged. The layout runs each
  `render()` at once after admitting the viewer; one that throws or rejects is
  logged with its `id` and left out, so one banner cannot take the console
  down. Only `render()` is caught: return elements that only draw.

- **An app can regroup the admin sidebar, core's pages included (t-1161,
  #1391).** `registerNavArrangement()` in `lib/admin-nav/registry.ts`, called
  from `initAppNav()`, sets an ordered list of groups, each naming its pages by
  `href` (core's or the app's), with optional folding subgroups and
  `audience: 'staff'` for a group drawn to platform viewers only. It runs after
  the sidebar's viewer, mode, capability and lock rules, so it moves pages and
  never decides who sees them: a page it neither places nor omits (t-1179)
  stays in its own section after the groups. Nothing set leaves the sidebar as
  it was.

- **The footer's attribution line can carry a link (t-1162, #1389).**
  `footerCopyright` in `lib/app/footer.ts` may now be a list of text and
  `{ label, href }` parts, typed `FooterCopyright` from
  `lib/footer/copyright.ts`; both footers draw it with one component, so they
  cannot disagree. The scaffold is unchanged: a fork that links the line
  changes its own annotation to `FooterCopyright`. `resolveFooterCopyright()`
  now returns the list as given (an empty one as `null`) as well as a string.

- **Seeds publish their workflows through the version service (t-1165,
  #1248).** `publishVersion()` in
  `lib/orchestration/workflows/version-service.ts` publishes a definition code
  holds as a workflow's next version: it takes erasure's locks and the row
  lock, pins the version, clears any draft and writes the `workflow.publish`
  audit row in the same transaction, through the `client` it is given (a seed
  passes the one it is handed). A definition equal to the published one writes
  nothing, so `010-model-auditor` no longer adds a version on every reseed. It
  runs the schema, DAG and step-settings checks, not the semantic ones, which
  read rows a seed may not have written yet. A fork seed that writes
  `AiWorkflowVersion` rows itself should call it instead.
  `adminAuditLogData()` in `lib/orchestration/audit/admin-audit-logger.ts`
  returns the row `logAdminAction()` writes, for a caller writing it in its
  own transaction.

### Fixed

- **Anthropic models are called and discovered under the ids Anthropic's API
  accepts (t-1185, #1116).** OpenRouter writes a Claude version with a dot
  (`claude-haiku-5.5`), which the API answers with a 404. The Anthropic
  provider now sends the dashed id (`claude-haiku-5-5`), so a matrix row or
  agent saved under a dotted id works without being edited; nothing stored is
  rewritten. Discover offers Anthropic models only under the dashed id, and
  marks a model `inMatrix` when a row holds the slug its add would derive. The
  bulk add (`POST /provider-models/bulk`) now names such a slug clash in
  `conflicts` instead of counting it as skipped with no reason.

- **A workflow agent step that runs out of tool calls now fails (t-1184,
  #957).** An `agent_call` step still calling tools when it reached
  `maxToolIterations` completed with the last tool turn's content, often
  empty, as its output, and the next step ran on it. It now fails with
  `agent_call_tool_loop_cap` (not retriable), as chat does with
  `tool_loop_cap`, so the step's error strategy decides what happens. This
  applies in single-turn and multi-turn mode and on resume; an orchestrator
  sees it as a failed delegation, and now counts what any failed delegation
  billed in its totals and budget checks. A workflow that relied on the old output
  should raise `maxToolIterations` or set an error strategy on the step.

- **A webhook subscription delivery whose process ended before its first
  attempt is now sent (t-1182, #1224).** A new `AiWebhookDelivery` row was
  written `pending` with no `nextRetryAt`, and `processPendingRetries()` read
  only rows that had failed once, so a serverless instance frozen or recycled
  between the write and the attempt lost the event for good. Event hooks were
  fixed the same way in t-1012. A row is now written holding a claim lease
  (`nextRetryAt` five minutes on), its first attempt claims it before sending,
  and the tick sends a `pending` row whose lease has run out. A manual retry's
  reset takes a lease too, and a manual retry of a `pending` row still holding
  its lease answers 409. An email recovered this way keeps its Resend
  idempotency key. Delivery is at least once: a POST that succeeded but whose
  outcome was never written is sent again, so a receiver should tolerate a
  repeat. A fork that reads `nextRetryAt` as "has failed and will be retried"
  should check `status` as well. Rows written before this release are
  not swept up.

- **A server page's call to its own API is rate-limited as the visitor, not the
  server (t-1181, #967).** `serverFetch` now sends the visitor's IP in
  `x-sunrise-client-ip`, signed with a key derived from `BETTER_AUTH_SECRET`
  and valid for up to 60 seconds, and `getClientIP` (`lib/security/ip.ts`)
  takes it before `X-Forwarded-For` / `X-Real-IP` only when the signature
  verifies. Before, every signed-out visitor of a page that read through
  `serverFetch` shared the server's one bucket, so a busy public page could
  429 them all at once. Nothing to change in an app: pages calling
  `serverFetch` and key resolvers calling `getClientIP` get the visitor's IP.
  `serverFetch` also now keeps `init.headers` passed as a `Headers` object or
  a tuple list; the `fetch` path used to drop them.

- **An evaluation result keeps the case it was scored against (t-1180, #1249).**
  `AiEvaluationCaseResult` gains a nullable `scoredCase` JSON column
  (`{ input, expectedOutput, metadata, referenceCitations }`), written by the
  run worker from the case it graded, so editing a case no longer rewrites what
  past runs show. The migration fills it for existing rows only where the copy
  is exact (the dataset is unchanged since the run was queued); the rest stay
  `null`. `loadScoredCases` (`lib/orchestration/evaluations/datasets/scored-cases.ts`)
  is now `loadScoredCases(results, runs, datasetWhere)`: it takes the result
  rows (`{ id, runId, datasetCaseId, scoredCase }`) rather than case ids, plus
  their runs (`{ id, datasetContentHash }`), keys its answer by result id, and
  returns `referenceCitations` and `recorded`. `recorded: false` means the
  current case, which may have changed since it was scored. A row with no copy
  counts as recorded while its dataset is unchanged since its run was queued.
  A caller passing case ids must pass the results and runs instead. The run
  cases endpoint's `datasetCase` carries `recorded`. Pairwise verdicts refuse a
  pair whose question changed between runs (`case_changed_between_variants`) or
  whose scored case is unknown (`scored_case_unknown`), and failure mining
  skips the latter. Apps reading a result's case should go through
  `loadScoredCases`, not join `datasetCaseId` to the live case.

- **`constraintExists` no longer passes on another table's constraint
  (t-1178, #1288).** It is now scoped to `current_schema()`, and when the
  name is on more than one table there it fails, naming them, instead of
  reading whichever row came first: a `LIKE … INCLUDING ALL` copy keeps the
  original's constraint names and could answer for a constraint the live
  table had lost. Copies Postgres keeps on partitions and inheritance
  children are not counted. Its signature is unchanged. A fork probe that
  now fails this way should move to `tableConstraintExists`.
- **Publishing checks each step's settings (t-1166, #1133).** Publish and
  rollback now parse every step's `config` as the engine does when it runs:
  the error settings every step has, and the schema its executor uses
  (`stepConfigSchemas()` in `lib/orchestration/workflows/step-config.ts`). A
  setting the step would refuse, such as an `agent_call` with
  `maxToolIterations` over 20, is refused with a 400 naming the step instead
  of failing when the step runs, and the Validate and dry-run reports list it
  as `INVALID_STEP_CONFIG`, as does the builder's issue panel. Creating a workflow still publishes v1 without it,
  as without the DAG and semantic checks. A stored workflow with such a
  setting keeps running its published version, failing at that step as
  before; its next publish, and a rollback to such a version, are refused
  until the setting is fixed. Two built-in templates carry one:
  `tpl-inbound-conversation-handler` until its agent is chosen, and
  `tpl-autonomous-research`, whose guard asks for `failAction: 'retry'`, which
  the guard has never accepted.

- **Shared links resolve against the configured app URL (t-1167, #1205).** The
  root `metadata` in `app/layout.tsx` now sets `metadataBase` from
  `NEXT_PUBLIC_APP_URL` (`resolveMetadataBase()` in
  `lib/seo/metadata-base.ts`), so a relative `og:image` or an
  `app/opengraph-image` no longer unfurls against localhost. Unset, it is left
  to Next as before. On Vercel, previews built with production's URL now show
  production's image; set `metadataBase` in `brandRootMetadata` to choose
  another, which is then used instead. A fork carrying a `metadataBase` edit to
  `app/layout.tsx` can drop it.

## [0.22.1] — 2026-12-01

> **Alpha release.** Thirtieth tagged Sunrise release. **PATCH bump**: one
> fix for MCP keys that 0.22.0 stopped, and two dependency advisories
> cleared. 0.22.0 made every MCP request check that the key's creator could
> still mint it on core's admin route. An app
> that lets customers make keys on its own route, and narrows `canAdminister`
> to keep them out of the admin console, lost every customer key at the next
> request. The fix is an optional face on the authorization policy,
> `canUseMcpKey`, that an app answers to say who keeps a key working. It is
> released as a patch because it repairs what 0.22.0 broke, and nothing
> changes for an app that leaves the face out. Measured against `v0.22.0`:
> 1 PR merged, no direct commits, 1 issue closed as fixed; the suite is
> 1,752 files and 37,245 tests.
>
> ## What a fork has to do
>
> **Merge it.** No migration, seed or env var change. **Keep your own
> `version`** in `package.json` and the lockfile if you set one.
>
> **If your policy narrows `canAdminister` so that org owners or admins can't
> mint keys on the admin route**, and they make keys on a route of your own,
> answer `canUseMcpKey(viewer, scope)` in `lib/app/authorization.ts`. Until you
> do, their keys stop at the next request, as they did on 0.22.0. If your
> policy recognises the standing check by its shape (a `'mcp-key'` source, no
> resource, `tier: 'org'`), move that rule into `canUseMcpKey` and drop the
> shape match. A policy that spreads `DEFAULT_AUTHORIZATION_POLICY` and adds
> nothing behaves as on 0.22.0.
>
> **Conflicts to expect:** only if you edited `lib/auth/authorization.ts`,
> `lib/orchestration/mcp/auth.ts` or
> `app/api/v1/admin/orchestration/mcp/keys/route.ts`. Take Sunrise's version
> and re-apply your edits.
>
> **Changes a build will not catch:** once you answer `canUseMcpKey`, the
> admin mint route refuses with `409` a key its minter could not use, instead
> of creating one that fails on first use.
>
> **Run `npm install`.** The lockfile moves `cross-spawn` to 7.1.2 and
> `engine.io` to 6.6.13, which clear the two advisories in the Security
> entry below. `package.json` is unchanged apart from the version.

### Security

- **Two dependency advisories cleared by a lockfile update (t-1157).**
  `cross-spawn` 7.0.6 → 7.1.2 fixes command injection when spawning batch
  files on Windows ([GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m),
  critical); it sits under `eslint`, `prisma`'s local dev server and
  `@vercel/blob`. `engine.io` 6.6.11 → 6.6.13, with its own `ws` 8.23.1,
  fixes a denial of service through an unhandled upgrade error
  ([GHSA-v775-f652-7rv6](https://github.com/advisories/GHSA-v775-f652-7rv6),
  high); it sits under `react-email`'s preview server (`socket.io`), a
  development tool that does not run in the app. `npm audit` reports no
  vulnerabilities after the update.

### Added

- **An app can say who keeps an MCP key working (t-1156, #1403).** The
  authorization policy gains an optional face, `canUseMcpKey(viewer, scope)`.
  When the registered policy answers it, the MCP key standing check (every
  MCP request, and key rotation) asks it instead of core's admin mint route,
  so an app that lets people make keys on its own route can narrow
  `canAdminister` to keep them out of the admin console without stopping
  their keys. Membership is still checked first and cannot be widened. A
  throwing face refuses the key, and safe mode refuses every key. With the
  face left out, which is what a policy spreading
  `DEFAULT_AUTHORIZATION_POLICY` gets, nothing changes: the key works while
  its creator could still mint it on the admin route. A fork carrying a
  policy that recognises the standing check by its shape (a `'mcp-key'`
  source, no resource, `tier: 'org'`) can move that rule into
  `canUseMcpKey` and drop the shape match.

### Changed

- **The admin MCP key mint route refuses a key its minter could not use
  (t-1156, #1403).** `POST /api/v1/admin/orchestration/mcp/keys` now asks the
  per-request standing check of the minter in the key's org first and answers
  `409` instead of creating a key that would be refused on first use, as
  rotation already did. With no `canUseMcpKey` registered this matches what the
  route already admitted; it matters once an app's `canUseMcpKey` is narrower
  than its `canAdminister`.

## [0.22.0] — 2026-11-30

> **Alpha release.** Twenty-ninth tagged Sunrise release. **MINOR bump**: new
> fork seams, new public API, six migrations and four new optional env vars.
> The headlines are **billing** (§139: plans as bundles of entitlements,
> taking payment through a provider with Stripe first, the org's billing page,
> choosing a plan at signup, and usage reported each period with an overage
> rule) and **org subdomains** (§140: an org claims `acme.<parent>`, which is
> served as that org, with one sign-in across them). Both are off unless
> configured, and only at `TENANCY_MODE=multi`. Also in this release:
>
> - **Brand seams for a fork's own look:** a band above the admin sidebar,
>   two brand slots on the sign-in pages, and a file for its web fonts and
>   root metadata, so none of them means editing a platform layout.
> - **An org's AI budget can count over the app's own window**, such as a
>   trial's dates or a billing cycle, instead of the calendar month.
> - **Named admin tiers can be granted to a MEMBER**, and carried by an org
>   invitation.
> - **MCP keys stop working** once their creator leaves the key's org or could
>   no longer mint one, and the MCP audit log no longer keeps the arguments of
>   a tool that processes personal data.
> - **Embedding results say whether the org's own key paid.**
> - Knowledge chunks keep their place in the document, and chunk keys no
>   longer collide.
>
> Measured against `v0.21.0`: 29 PRs merged, no direct commits, 20 issues
> closed as fixed; the suite is 1,752 files and 37,236 tests.
>
> ## What a fork has to do
>
> **Run the six migrations** (`npm run db:migrate:deploy`):
> `20261126090000_knowledge_chunk_position`,
> `20261127090000_org_billing_subscription`,
> `20261128090000_billing_webhook_event`,
> `20261129090000_billing_usage_report`,
> `20261130090000_org_membership_grant` and
> `20261201090000_org_subdomains`. All are additive. No seed changes. The
> last is dated 2026-12-01, so timestamp any migration of your own after
> `20261201090000`; one dated earlier sorts before it, and a fresh database
> would then apply the two in a different order from an existing one.
>
> **Four new env vars, all optional and read only at `multi`:**
> `BILLING_PROVIDER`, `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (billing,
> see `.context/billing/billing.md`), and `ORG_SUBDOMAINS_PARENT` (subdomains,
> see `.context/tenancy/domains.md`). Leave them unset and nothing changes.
> **With `ORG_SUBDOMAINS_PARENT` set, boot fails** unless the host of
> `BETTER_AUTH_URL` is the parent or under it, and the parent is not a single
> label such as `localhost`. Turning subdomains on signs out every session
> that predates the switch.
>
> **Run `npm install`.** It brings `stripe` (exact, `23.1.0`, loaded only when
> `BILLING_PROVIDER=stripe`), and `picomatch` and `@types/picomatch` as dev
> dependencies. When you merge `package.json`, keep `stripe` exact and keep
> your own `version`.
>
> **Five new fork-owned scaffolds** ship empty. Take each as it is, and fill
> the ones you need:
>
> - `lib/app/billing.ts` (`initAppBilling()`): register plans, a fallback
>   plan, another payment provider, or how usage notices are sent.
> - `lib/app/subdomains.ts` (`appReservedSubdomains`, `initAppSubdomains()`):
>   names you reserve, and a check on each claim.
> - `app/brand-root.ts`: your `next/font` classes for `<html>`, and extra root
>   metadata such as a `manifest`. **If you edited `app/layout.tsx` to load
>   fonts or add a manifest, move that here and take Sunrise's layout.**
> - `components/brand/admin-band.tsx`: a band above the admin sidebar, with a
>   switch that moves the user actions and the acting org into it.
> - `components/brand/auth-brand.tsx`: a band and a mark for the sign-in
>   pages. **If you edited `app/(auth)/layout.tsx` to add your mark, move it
>   into `AuthBrand` and take Sunrise's layout.**
>
> **Core admin sections grew:** `billing`, `domains` and `subdomains`. A page
> you registered under `/admin/billing`, `/admin/domains` or
> `/admin/subdomains` is now refused at init. Move it.
>
> **Read `x-sunrise-org` only through `requestOrg()`**
> (`lib/tenancy/request-org.ts`). A whole-tree test now fails on any other
> reader of `TENANT_HEADER_NAME`.
>
> **Conflicts to expect,** each resolved by taking Sunrise's version unless
> said otherwise:
>
> - **`app/admin/layout.tsx`:** the sidebar and page now sit one `div`
>   deeper, so that block is re-indented. Re-apply your own edits inside it,
>   one level in.
> - **`app/layout.tsx` and `app/(auth)/layout.tsx`:** see the scaffolds above.
> - **`proxy.ts`:** host routing for org subdomains, the matcher gains
>   `'/api/:path*'`, and `CROSS_ORIGIN_TOKEN_ROUTES` moved to
>   `lib/security/cross-origin-token-routes.ts`. Keep your own additions.
> - **`lib/auth/config.ts`:** cross-subdomain cookies and trusted origins.
> - **`prisma/schema/tenancy.prisma`, `auth.prisma` and `platform.prisma`:**
>   new models; `Org` gains six relation lines (billing and subdomains),
>   `OrgMembership` one (its grant), and `User` the field `signupOrgTiers` and
>   three subdomain relations. Keep your own relations beside them.
> - **`tests/setup.ts`:** four new seam pins, for `lib/app/billing`,
>   `lib/app/subdomains`, `lib/app/authorization` and
>   `lib/app/sealed-stores`. Keep your own pins and take all four. **Your
>   authorization policy and sealed stores no longer run in Sunrise's tests**;
>   test them in `tests/unit/lib/app/authorization.test.ts` and
>   `sealed-stores.test.ts`, as the Fixed entry below says.
> - **`.github/workflows/ci.yml`:** `smoke-multi` runs the billing smokes
>   against a pinned `stripe/stripe-mock` service, and `test-changed` runs the
>   always-run tests.
> - **`lib/i18n/messages/en.json`:** new keys for billing, org domains and
>   member tiers.
> - **`lib/app/ci.ts`:** its header comment changed. Keep your entries and
>   take the new comment.
>
> **Your tests will flag:**
>
> - `tests/unit/lib/app/defaults.test.ts`: it gains rows for
>   `lib/app/billing.ts` and `lib/app/subdomains.ts`. Pin your values; don't
>   delete the rows.
> - `tests/unit/app/brand-root.test.tsx`,
>   `tests/unit/components/brand/admin-band.test.tsx` and
>   `auth-brand.test.tsx`: each pins its scaffold as empty. Pin what yours
>   renders.
> - A test double that sets `McpAuthContext.createdBy: null` no longer
>   type-checks; give it a user id.
>
> **Changes a build will not catch:**
>
> - An MCP key stops working (`401`) once its creator leaves the key's org,
>   or could no longer mint one under your policy.
> - `McpAuditLog.toolSlug` now holds the capability slug the call ran, not
>   the name it was sent as, and personal-data tools' arguments are withheld.
> - New chunk keys carry the whole document id and may end in `~N`; code that
>   parses them should allow both.
> - The chat refusal for `org_budget_exceeded` now reads "AI Budget Reached" /
>   "…its AI budget for this period."
> - Billing audit rows record the plan as `metadata.plan`, not `planKey`.
> - Org erasure cancels the org's live subscriptions first, and refuses
>   (`409 BILLING_NOT_CANCELLED`) while the org may be paying at a provider
>   that is switched off.
> - On an org host, `serverFetch()` acts for the host's org, not the
>   session's.
>
> **For ConQuest in particular:** its agency access can move to the member
> tier grant (`OrgMembershipGrant`), a trial's AI budget can count over the
> trial's dates (`registerOrgBudgetWindow()`), its embedding spend can leave
> out own-key calls (`ownKey`), and its root-layout, admin-band and sign-in
> brand edits can move into the new scaffolds.

### Added

- **Web fonts and root metadata without editing the root layout (t-1155,
  #1200).** A new fork-owned scaffold, `app/brand-root.ts`, exports
  `brandFontClassName` (the `next/font` variable classes, which
  `app/layout.tsx` now puts on `<html>` beside `data-surface`) and
  `brandRootMetadata` (merged over the root metadata, for a `manifest`; the
  tab icon still comes from `app/favicon.ico` and `app/icon.svg`, which take
  priority over `icons`). Both ship empty, and then the server-rendered
  `<html>` gets no class from the seam and the root metadata is unchanged. A
  fork that edited `app/layout.tsx` to load its fonts or add a manifest can
  move that into `app/brand-root.ts` and drop the edit. See
  `.context/ui/surface-theming.md`.

- **An org's AI budget can count over the app's own window (t-1150, #1365).**
  `registerOrgBudgetWindow(({ orgId, now }) => ({ from, to }))`, from
  `lib/tenancy/entitlements.ts` and called in `initAppEntitlements()` beside
  the meters, sets the window every org's `quotas.monthlyBudgetUsd` counts
  over: a trial's dates or a billing cycle, in place of the UTC calendar
  month. The spend gate and `checkBudget()` sum the org's spend from `from` up
  to `to`. `orgBudgetWindow()` and `utcMonthWindow()` in
  `lib/orchestration/llm/spend-caps.ts` answer the window, and
  `OrgCapState` gains `window`. With nothing registered the budget counts over
  the month as before. A window function that throws, or answers a window that
  does not contain now, leaves that org on the month and is logged, so a
  broken window never lifts a cap. The global cap, agents' own budgets and the
  per-org usage report stay monthly. Give the window fixed boundaries: one
  that moves with now misses the caches. `forgetOrgCap()` now also drops the
  org's cached window and total. The chat refusal for `org_budget_exceeded`
  now reads "AI Budget Reached" / "Your organisation has reached its AI budget
  for this period." in place of "Monthly Budget Reached" / "…its monthly AI
  budget." See `.context/admin/orchestration-costs.md`.

- **Admin band (§90 t-1152, #1392).** A new fork-owned scaffold,
  `components/brand/admin-band.tsx`, puts a full-width band across the top of
  the admin console, above the sidebar and the page. `AdminBand` ships
  rendering nothing and is handed the org being acted in (`orgName`, at
  `multi`) and the org-tier page patterns (`orgTierPages`), the same values
  the admin header gets. `adminBandCarriesHeaderActions`, off by default, says
  the band shows the user actions and the acting org itself; `AdminHeader`
  then leaves both out, through its new optional `actionsInBand` prop. The
  header's "Acting in …" label is now its own client component,
  `ActingOrgLabel` (`components/admin/acting-org-label.tsx`), which names the
  org on org-tier pages only; a band that carries the header's actions renders
  it beside `<HeaderActions />`. **Merge
  note:** `app/admin/layout.tsx` now wraps the sidebar and page in one more
  `div` under the shell, so that block is re-indented; a fork carrying edits
  inside it will conflict there and can re-apply them one level deeper. See
  `CUSTOMIZATION.md` §2.

- **Sign-in brand slots (§90 t-1153, #1198).** A new fork-owned scaffold,
  `components/brand/auth-brand.tsx`, gives the auth pages two places for a
  fork's brand: `AuthBand`, full width across the top of the page, and
  `AuthBrand`, inside the centred column directly above the form. Both ship
  rendering nothing, so an install that leaves them alone sees no change.
  `app/(auth)/layout.tsx` renders both; its outer wrapper is now a flex column,
  so with a band the page stays one screen high while the form still fits, and
  the theme toggle is raised (`z-10`) so it stays over a band. A fork that edited the auth
  layout to add its mark can move that markup into `AuthBrand` and drop the
  edit. See `CUSTOMIZATION.md` §2.

- **Org subdomains: claim, release, reclaim and choose a primary (§140
  t-1136).** Three models in `prisma/schema/tenancy.prisma`: `OrgSubdomain`
  (org-owned, row-isolated, in the org export; `name` unique across the
  install, `status` `LIVE` or `HELD_FOR_REVIEW`, `primaryOrgId` on the org's
  one primary), `OrgSubdomainHold` (a name held for 90 days after it stops
  being live) and `OrgSubdomainBlockedName` (names platform staff blocked);
  both are system models. Migration `20261201090000_org_subdomains`. The org
  API is `/api/v1/orgs/[id]/subdomains` (list and claim; `PATCH` to make one
  primary, `DELETE` to release), for the org's OWNER and ADMIN through the new
  `org.subdomains` resource kind; a refused claim is a 409 whose
  `details.reason` is `not_allowed`, `taken` or `not_available_yet`, and
  claims are capped at 10 an hour per org. Platform staff get
  `/api/v1/admin/subdomains` (the review queue, approve, refuse, revoke,
  blocked names, clearing a hold). A new platform meter, `subdomains`
  (`SUBDOMAINS_METER_KEY`), counts live and held names; **with no limit set
  the limit is one**, and the claim is exact and fails closed. It appears
  beside seats wherever meters are listed, including `/admin/orgs/[id]`.
  **A new fork seam, `lib/app/subdomains.ts`**, ships empty:
  `appReservedSubdomains` and `initAppSubdomains()`, in which an app calls
  `registerSubdomainNameCheck()` (`lib/tenancy/subdomain-names.ts`) to answer
  `allow`, `hold` or `refuse` for each claim. Routing on a subdomain is
  t-1138, below. See `.context/tenancy/domains.md`.

- **Subdomain screens (§140 t-1137).** An org's OWNER and ADMIN get
  **Domains** (`/admin/domains`, org-tier, `multi` only): its names with
  their status, claim, release and make primary, its released names still
  held, and each refusal in plain words. Platform staff get **Subdomains**
  (`/admin/subdomains`): the names awaiting review across every org, with
  approve and refuse, the blocked names, and a sidebar count of names
  awaiting review. `/admin/orgs/[id]` lists the org's names, with revoke.
  `GET /api/v1/admin/subdomains` takes `orgId` to narrow the list to one org.
  **`POST /api/v1/admin/subdomains/[subdomainId]/refuse` now requires a body,
  `{ reason }`**, kept on the `subdomain.refuse` audit entry (unreleased
  since t-1136). **`domains` and `subdomains` join `CORE_ADMIN_SECTIONS`**:
  a fork that registered an org-tier admin page under `/admin/domains` or
  `/admin/subdomains` must move it.

- **Org subdomains route to their org (§140 t-1138).** New, optional
  `ORG_SUBDOMAINS_PARENT` (applies only at `TENANCY_MODE=multi`; unset, every
  request is handled as before and nothing is read): `acme.<parent>` is
  served as the org holding the live name `acme`. An unknown, held or
  released name, or a suspended org's, is a 404. A failed lookup is a 503
  with `Retry-After` that never falls back to the session's org. On an org
  host the fork's tenant resolver is not asked. `/admin/**` and the sign-in
  pages redirect to the install host with a 308; `/api/v1/admin/**` and the
  sign-in APIs answer 404; an API key, embed token or MCP key of another org
  answers 403. **New server reads in `lib/tenancy/request-org.ts`:
  `requestOrg()`**, the org a request names before its session (an org
  host's own, derived from `Host` and never from a header, else
  `x-sunrise-org`), **`getRequestHostOrg()`** for public pages, and
  `credentialServesHost()`, `refuseCredentialOffHost()` and
  `credentialHostRefusal()`. **Every reader of
  `TENANT_HEADER_NAME` now goes through `requestOrg()`, and a whole-tree test
  fails on any other**: a fork that reads `x-sunrise-org` itself must call
  `requestOrg()` instead. **`resolveAppFrameAncestors(request, context)` is
  passed a second argument**, `{ orgId, hostKind }` (`ResolvedRequestOrg`,
  `lib/tenancy/host-routing.ts`); the scaffold is unchanged, so a
  one-argument resolver keeps working, and a fork that answers per org adds
  the parameter. An `APIError` may carry `headers`, which `handleAPIError()`
  sends (`HostLookupError` carries `Retry-After`). `applyRateLimit(request, namedOrgId?)` takes the org the
  proxy resolved. The proxy's matcher gains `'/api/:path*'`. See
  `.context/tenancy/domains.md` and the deployment guides' wildcard sections.

- **One sign-in across org subdomains (§140 t-1139).** With
  `ORG_SUBDOMAINS_PARENT` set at `TENANCY_MODE=multi`, the session cookie is
  set on the parent domain (better-auth's `crossSubDomainCookies`), and
  `https://*.<parent>` is a better-auth trusted origin, so a member signed in
  on the install host is signed in on every live org subdomain. **At `multi`,
  boot now fails when `ORG_SUBDOMAINS_PARENT` is set and the host of `BETTER_AUTH_URL`
  is not the parent or under it, or when the parent is a single label such as `localhost`, whose cookie browsers drop (use `sunrise.localhost` locally).** Turning subdomains on signs out anyone
  whose only session predates the switch: the proxy deletes each better-auth
  cookie's host-only copy. `/api/auth/clear-session` and account deletion
  also delete the parent-domain copies. **`safeCallbackUrl(url, fallback,
  allowedOrigins?)` takes an optional third argument**: absolute URLs on
  exactly those origins. Without it, behaviour is unchanged. The login page
  passes the install origin, plus the `callbackUrl`'s own origin when it is
  a live org subdomain (`signInReturnOrigins()`,
  `lib/tenancy/sign-in-return.ts`), so a sign-in started on an org host
  returns there. `LoginForm`, `OAuthButtons` and `OAuthButton` take an
  optional `returnOrigins` prop. `CROSS_ORIGIN_TOKEN_ROUTES` moved from
  `proxy.ts` to `lib/security/cross-origin-token-routes.ts`. **On an org
  host, `serverFetch()` sends its self-call for that host**, so the API acts
  for the host's org rather than the session's: to the org host's own public
  address, or through an internal address with the org host's `Host` (via
  `node:http(s)`). A signed-in member sent to the install
  host's sign-in pages with a live org host as `callbackUrl` is redirected
  back there. With nothing configured,
  cookies, trusted origins, CORS, CSP and `serverFetch()` are unchanged.

- **Embedding results say whether the org's own key paid (#1369).**
  `EmbedTextResult` and `EmbedBatchResult` (`lib/orchestration/knowledge/embedder.ts`)
  carry `ownKey`: the flag their cost row already records. It is `true` for a
  call on the org's own provider key (§137), and for a batch run only when
  every batch was. A caller keeping its own spend tally can now tell own-key
  spend from platform spend. `searchKnowledgeWithEmbedding`'s `embedding`
  carries it too. Core always sets it. It is optional in the type
  so a fork's existing test doubles still compile; read absent as `false`.

- **`adminRouteAdmits()` asks a route's admission question away from a request
  (t-1132).** `lib/auth/route-admission.ts` exports it and `tierScope()` (moved
  there from `lib/auth/guards.ts`, which now imports it). It asks the registered
  policy's `canAdminister` exactly as `withAdminAuth` would for a route
  declaring `{ tier, requires }` at `pathname`, inside the given org. **A fork
  that edited the guard's private `tierScope`** will find it in the new module.

- **Granting named admin tiers to a MEMBER (t-1123).** A new model,
  `OrgMembershipGrant` (one per membership, `onDelete: Cascade` with it),
  lists the named tiers a MEMBER holds in their org. `registerAdminTier()`'s
  `holds` is now **optional**: a tier registered without one is held by a
  MEMBER whose grant lists it, and the new `grantable` option (default `true`
  with no `holds()`, `false` with one) says whether org admins may grant it.
  An org admin sets a grant with `PUT /api/v1/orgs/[id]/members/[userId]/tiers`
  or on the Members page; `POST /api/v1/orgs/[id]/invitations` and
  `POST /api/v1/orgs/[id]/members` take `tiers`, and an accepted invitation
  writes the grant with the membership (`InvitationMetadata.tiers`,
  `User.signupOrgTiers` for the t-838 heal). A role change away from MEMBER
  deletes the grant. `GET /api/v1/orgs/[id]/members` returns each member's
  `tiers` and the `grantableTiers`. New helpers in `lib/tenancy/tier-grants.ts`
  (`membershipGrantHolds()`, `grantableAdminTiers()`) and
  `setMemberTiers()` in `lib/tenancy/lifecycle.ts`. Both export manifests
  carry the grant inside the membership rows. With no grantable tier
  registered, or at `TENANCY_MODE=single` (where the tier arm admits nobody),
  nothing is grantable and nothing changes. A fork that built its own grant (ConQuest's
  agency access) can move to this one. Migration
  `20261130090000_org_membership_grant`. A fork that edited `OrgMembership`
  merges one new relation line.

- **Billing plans, and each org's plan (§139 t-1093).** A new seam,
  `lib/app/billing.ts` → `initAppBilling()`, shipped empty: an app registers
  plans with `registerPlan()` (every switch the plan decides, on or off; meter
  limits; an AI budget; an optional price lookup key) and names a free
  fallback plan with `setFallbackPlan()` (`lib/billing/plans.ts`). Platform
  staff assign a plan on `/admin/orgs/[id]` or with
  `PATCH /api/v1/admin/orgs/[id]/plan`, which writes only what the plan
  decides (`applyPlan()`) in one transaction under the org's billing lock
  (`billingLockKey()`), is audited as `org.plan.assign`, and writes nothing
  when re-assigned. Plans apply only at `TENANCY_MODE=multi` with a plan
  registered; no payment provider is needed. New published model
  `OrgBillingSubscription` (one per org, org-owned, in the org export) with
  enum `BillingSubscriptionStatus`, and a new named-only caps writer
  `updateOrgQuotas()` in `lib/tenancy/org-settings.ts`. `setOrgSwitches()` now stores `on`
  and `off` sorted, as a read returns them, so one set has one stored form. **A fork's tests**:
  `tests/setup.ts` now pins `initAppBilling` to a no-op, as it does
  `initAppEntitlements`; a fork that fills the seam pins its new row in
  `tests/unit/lib/app/defaults.test.ts`. See
  [`.context/billing/billing.md`](./.context/billing/billing.md#plans).
- **Taking payment through a provider, with Stripe first (§139 t-1094).**
  Off unless `BILLING_PROVIDER` is set, and only at `TENANCY_MODE=multi`;
  with it unset nothing changes and the `stripe` package (a new dependency)
  is never loaded. `BILLING_PROVIDER=stripe` with `STRIPE_SECRET_KEY` and
  `STRIPE_WEBHOOK_SECRET` turns on the Stripe adapter
  (`lib/billing/providers/stripe.ts`, API version pinned in code). An app
  adds another provider from `initAppBilling()` with
  `registerBillingProvider()` (`lib/billing/provider.ts`, the provider-neutral
  `BillingProvider` interface); `billingProviderState()` /
  `billingProvider()` in `lib/billing/config.ts` say which is on. New routes:
  `POST /api/v1/orgs/[id]/billing/checkout` and `/portal`, for the org's
  OWNER only (resource kind `org.billing`); and
  `POST /api/v1/billing/webhook/[provider]`, signature-verified over the raw
  body, IP-keyed in the rate-limit policy. The webhook records each event
  once in the new published model `BillingWebhookEvent` (org-owned, in the
  org export) and applies the provider's current subscription under the
  lapsed rule: past due keeps the plan, cancelled or unpaid applies the
  fallback plan. `OrgBillingSubscription` gains `providerStatus`,
  `providerLive`, `cancelAtPeriodEnd` and a unique (`provider`, `customerRef`). Three
  config-health checks (`billing_provider`, `billing_single_tenant`,
  `billing_fallback_plan`). **Org erasure now cancels the org's live
  subscriptions at the provider before it deletes anything**, and refuses
  (409 `BILLING_NOT_CANCELLED`) while the org may still be paying at a
  provider that is not switched on; `EraseOrgResult` gains
  `subscriptionsCancelled`. CI's `smoke-multi` job runs the new
  `smoke:billing-webhook` and a pinned `stripe/stripe-mock` service. See
  [`.context/billing/billing.md`](./.context/billing/billing.md#setting-up-stripe).
- **The billing page in the org-admin console (§139 t-1095).** `/admin/billing`
  shows the org's plan and status, the current period, usage against each
  limit, the plans it could buy, and the checkout and portal buttons, to the
  org's OWNER; an ADMIN sees it read-only. It and its sidebar item exist only
  while billing is on. New route `GET /api/v1/orgs/[id]/billing` (OWNER and
  ADMIN acting in the org; 409 `billing_off` while off). `OrgSubscriptionView`
  gains `hasCustomer`. `/admin/billing` joins `ORG_TIER_ADMIN_PAGES`, and
  `billing` joins `CORE_ADMIN_SECTIONS` and `CORE_ACCESS_AREAS`: **a fork with
  its own page under `/admin/billing`** must move it, as registration now
  refuses a page inside a core section. See
  [`.context/billing/billing.md`](./.context/billing/billing.md#the-billing-page).
- **Choosing a plan at signup (§139 t-1096).** A pricing page links to
  `/signup?plan=<key>`. While billing is on, a key naming a registered plan is
  shown on the signup page, carried through the signup (the email form's body,
  or the OAuth state), checked again in the user-create hook, and recorded on
  the org a self-serve signup founds (`Org.settings.signupPlan`,
  `ORG_SIGNUP_PLAN_KEY`, with `readOrgSignupPlan()`, `takeOrgSignupPlan()` and
  `restoreOrgSignupPlan()` in `lib/tenancy/org-settings.ts`). A free plan is
  applied once the org's setup is finished (no org-created hook this process
  runs still owed): by `completeSignupOrg()`, else by the new `signupPlans`
  maintenance task (15 min, system scope). A paid plan is the signup's next
  step: the email form, the Google callback and the verification link go on
  to `/admin/billing?signup=plan` (the verification callback follows only that
  page from its `next` parameter), which starts its checkout. It waits until a
  subscription starts (the webhook removes it) or the owner declines it; the
  billing read answers it as `signupPlan` and the page offers it. New route
  `POST` / `DELETE /api/v1/orgs/[id]/billing/signup-plan` (the OWNER acting in
  the org, as checkout; `DELETE` audited as `org.billing.signup_plan.dismiss`).
  New module `lib/billing/signup-plan.ts` (`signupPlanOf()`,
  `signupPlanOffer()`, `signupContinuation()`, `signupContinuationForUser()`,
  `pendingSignupPlan()`, `takeUpSignupPlan()`, `dismissSignupPlan()`,
  `applyFreeSignupPlan()`, `applyWaitingFreeSignupPlans()`), and
  `SIGNUP_PLAN_PAGE`, `SIGNUP_NEXT_PARAM` and `signupNextOf()` in
  `lib/billing/routes.ts`. New optional plan field `availableAtSignup`
  (`PlanDefinition`; `RegisteredPlan.availableAtSignup` is always set): whether
  a signup link may choose the plan. Left out, a priced plan may and an
  unpriced one may not, so a plan staff assign by hand cannot be taken from a
  link; set `true` on the free tier a pricing page offers. Additive: `createSignupOrg()` takes an optional
  `signupPlanKey`, `signupOrgMemberships()` an optional third argument, and
  `SignupForm` an optional `continueTo`. An unknown plan, an invited signup, an
  app resolver's `join` or `install`, and billing off behave as before. See
  [`.context/billing/billing.md`](./.context/billing/billing.md#choosing-a-plan-at-signup).
- **Usage reported each billing period, and the overage rule (§139 t-1097).**
  A plan's new optional `meteredItems` (`PlanDefinition`;
  `RegisteredPlan.meteredItems` is always set) give a meter, or AI spend in
  cents (`ai_spend_cents`), an allowance per period and an overage rule
  (`lib/billing/overage.ts`): `warn` (the org is told near and at the
  allowance, nothing stops), `soft_cap` (usage continues and the excess is
  reported to the provider; needs `providerMeter` and a priced plan) or
  `hard_cap` (the allowance is written as the meter's limit, so
  `checkMeterQuota()` refuses past it). Warn and soft cap clear the meter's
  limit. Each closed period's soft caps are counted once and reported once
  per (org, meter, period) in the new published model `BillingUsageReport`
  with enum `BillingUsageReportStatus` (org-owned, in the org export), sent
  through `reportUsage()` by the new `usageReports` maintenance task (5 min,
  system scope); the webhook closes a period as it syncs the next, and a
  subscription's last period sends running totals. Org erasure reports the
  open period's total so far before it cancels, and a failed report is
  logged rather than stopping the erasure. Warn notices are recorded once per
  threshold in the new published model `BillingUsageNotice` and sent by the
  new `usageNotices` task (15 min); an app decides how with
  `setUsageNoticeHandler()` from `initAppBilling()` (it runs as the org), and with none the org's
  owners get the new `usage-notice` email. `OrgBillingSubscription` gains
  `endedAt`; `GET /api/v1/orgs/[id]/billing` gains `allowances`, shown on the
  billing page; `countMeterWithin()` in `lib/tenancy/meters.ts` counts a
  meter in a given window. Nothing changes until an app registers a plan
  with metered items. **Stripe setup:** each soft-capped meter must use the
  `Last` aggregation. See
  [`.context/billing/billing.md`](./.context/billing/billing.md#what-t-1097-built).
- **`AiKnowledgeChunk.position` (t-1106).** A nullable `Int`: the chunk's
  0-based place in its document, written whenever chunks are (upload, rechunk,
  the patterns seeder). Knowledge search returns it on each chunk, and
  `rebuildTextFromChunks` orders a document by it, so a multi-section document
  downloads in document order. Rows written before the migration are null; such
  a document is rebuilt with each section's chunks together in numeric order
  and its sections in slug order. **A fork that inserts chunk rows itself**
  should write `position`; a document with any null row falls back.

### Changed

- **Component tests read the strings an app registers (#1363).** The next-intl
  test helper (`tests/helpers/i18n.ts`, which `tests/setup.ts` applies to every
  file) now serves `catalogueFor('en')`: `en.json` plus the app's
  `registerAppMessages` strings, read on every call. A test rendering an
  `app.…` string shows its English instead of the key. With no app strings
  the catalogue is `en.json` alone, so existing tests are unchanged. **A fork
  that re-pointed the helper, or mocked next-intl with `catalogueFor` in its
  own tests,** can drop that edit. A test that mocks `@/lib/i18n/registry` and
  renders text must give the mock a `catalogueFor`.

- **`McpAuthContext.createdBy` is `string`, no longer `string | null`
  (#1358 follow-up).** Since an MCP key is refused once its creator is erased
  or leaves the key's org, an authenticated context always has one. Code that
  reads it can drop its null branch. **A fork's test double that sets
  `createdBy: null`** no longer type-checks; give it a user id. A resource
  handler's `ResourceCallContext.userId` stays nullable for such doubles,
  but the transport always fills it.

- **Billing audit rows record the plan as `metadata.plan` (§139 t-1096).**
  `org.billing.checkout` wrote it as `planKey`, which the audit logger's secret
  rule (a name ending in `key`) stored as `[REDACTED]`, so the row never said
  which plan. A reader of `metadata.planKey` reads `metadata.plan` instead.
- **The billing page says "set by platform staff" of a priced plan only
  (§139 t-1096).** `OrgBilling.subscription.assignedByHand` is now false for a
  plan with no price, which may be the one the founder chose at signup.
- **A switch with no `upgradeUrl` now links to the billing page while billing
  is on (§139 t-1095).** The 403's `details.upgradeUrl`, and a locked item and
  page, carry `/admin/billing` for a viewer admitted to the org tier (the
  org's OWNER and ADMIN by default) when the app registered no link. A
  named-tier holder and the install org get none, and the app's own link
  always wins. With billing off nothing changes.
- **A `package.json` script edit no longer runs the whole suite under
  `vitest --changed`, and CI's `test-changed` job runs `ALWAYS_RUN_TESTS`
  (t-1089, #1331, #1351).** `vitest.config.ts` now sets `forceRerunTriggers`
  to `package-lock.json`, `{vitest,vite}.config.*`, `tests/setup.ts` and
  `tsconfig.json`, which replaces Vitest's default (`package.json` and the
  config). A dependency bump still runs everything, by way of the lockfile.
  The `test-changed` job (forks on `CI_TEST_SCOPE=changed`) now calls
  `scripts/ci/run-scoped-tests.ts`, so the tests in `ALWAYS_RUN_TESTS`, and a
  fork's own in `lib/app/ci.ts`, run on PRs as well as locally. The runner
  now strips the `[name] ` prefix `vitest list` adds under a `projects`
  config, which it used to refuse. **A fork that
  has edited `ci.yml` to make this change itself** will see a conflict on that
  step and can take Sunrise's. **A fork with a test that reads `package.json`
  from disk** should declare it in `lib/app/ci.ts`, or a script edit that
  breaks it passes the PR. See `.context/testing/scoped-runs.md`.
- **Chunk keys for a repeated heading get a `~N` suffix (t-1102, #1215;
  recorded by t-1112).** `chunkMarkdownDocument` makes every chunk id unique
  within its document: the first chunk keeps its id, a later chunk with the
  same id becomes `…~2`, `…~3`, and so on. These ids are stored as
  `AiKnowledgeChunk.chunkKey`. Before this, a document with a heading repeated
  in it failed to upload on the unique key. **A fork that matches or parses
  chunk keys** should allow a trailing `~N`, after the `-N` index when there
  is one (`sortByKeySections` in `lib/orchestration/knowledge/document-text.ts`
  reads both).
- **Chunk keys carry the whole document id (t-1110).** They used its first 8
  characters, which for a `cuid()` are `c` plus the high digits of its
  timestamp, so two same-named documents created within a few tens of
  milliseconds (a bulk upload, a script, a fork's importer) got the same keys
  and the second one's upload failed. New keys are
  `<name-slug>-<document id>-<section>…`; stored keys keep the 8-character
  form until the document is rechunked. **A fork that builds or parses chunk
  keys** should not assume an 8-character id segment.

### Fixed

- **Adding an org member with `tiers` says which tiers were actually granted
  (t-1126).** `POST /api/v1/orgs/[id]/members` (and `addMember()`) now return
  `tiers` beside the membership row: the tiers its grant lists once the add
  commits. When no `role` is asked and the newcomer becomes `OWNER` by the
  first-owner bootstrap, or `ADMIN` by a healed signup record, the add still
  succeeds with `tiers: []` instead of reading as if the tiers were granted.
  The write runs SERIALIZABLE whenever it writes tiers (t-1127), and is retried
  up to three times when that fails it on a conflict (`P2034`).

- **The MCP audit log no longer keeps the arguments of a tool that processes
  personal data (#1349).** `McpAuditLog.requestParams` for a `tools/call` now
  holds only `{ name, arguments: WITHHELD_TOOL_ARGUMENTS }` unless the slug the
  call ran is a registered capability that does not declare `processesPii`; a
  call that never resolved to a tool withholds its name as well. The result
  code and timing are kept. **Changed:** `McpAuditLog.toolSlug` now holds the
  capability slug the call ran rather than the name it was sent as (a
  `customName`), and is empty for a call that never resolved, rate-limited
  calls included. Other methods' params are unchanged.
  `toolArgumentsAuditable(slug)` (`lib/orchestration/mcp/tool-registry.ts`)
  answers the question, and `callMcpTool()` takes an optional fourth
  `onResolved(slug)` callback that reports which slug it ran. **A fork
  carrying this as a divergence** can take ours and retire the row. Rows
  written before this change are not rewritten: they are pruned under the MCP
  audit retention setting (90 days by default, never when it is `0`), or an
  admin can purge them from the audit page.

- **A fork's authorization policy and sealed stores no longer run inside
  Sunrise's own tests (#1361, #1359).** **A fork's tests**: `tests/setup.ts`
  now pins `initAppAuthorizationPolicy` and `initAppSealedStores` to no-ops, as
  it does the other lazy `lib/app/*` inits. A test of your filled policy or
  stores goes in `tests/unit/lib/app/authorization.test.ts` or
  `sealed-stores.test.ts` (or `<seam>.<aspect>.test.ts`) and restores the seam
  with `vi.mock(…, (importOriginal) => importOriginal())`; anywhere else, mock
  the init yourself, as `authorization-safe-mode.test.ts` does. A local
  `vi.mock('@/lib/app/sealed-stores')` you carry in `org-provider-keys.test.ts`
  can go.
- **A self-serve signup at `TENANCY_MODE=multi` writes its founder's
  membership (§134 t-1062, found in §139 t-1096).** The batch that writes it
  removes the signup org's awaiting-founder mark with raw SQL, on an auth
  hook's stack that entered no org, and the data layer refuses raw SQL with
  no tenant context at `multi`: the founder was left in no org, and the
  sign-in heal failed the same way. The batch now runs in its own system
  scope, `runAsFounderJoin()` (`lib/tenancy/context.ts`), with one caller,
  `writeNewUserMemberships()`, pinned by `founder-release-sites.test.ts`.
- **`runStructuredCompletion` keeps the cost of a call that fails (t-1105,
  #1260).** When neither attempt parses, the default error is now a
  `ProviderError` (code `structured_output_invalid`) whose `usage` is the
  tokens both attempts were billed, and `onFinalFailure` receives that usage
  as `(usage?: LlmUsage) => Error`. An existing `() => Error` still fits. When
  the retry throws a `ProviderError`, a copy with the same prototype is
  thrown, so a subclass still matches `instanceof`, with the first attempt's
  tokens added to its `usage`; the caught instance is left as it was, so one
  thrown again is not billed twice (t-1109). Any other retry error is wrapped
  as the adapters wrap it (`toProviderError`: code, HTTP status and
  `retriable` from the error, the original as `cause`; a cancel gets code
  `aborted`) when the first attempt was billed, and keeps its `name` and stack, so a check for
  `err.name === 'TimeoutError'` or a retry on a 429 still matches (t-1109).
  The evaluation summary now logs
  that cost on failure. **A fork caller that logs cost** should read
  `err instanceof ProviderError ? err.usage : undefined` on its error path, as
  `completeEvaluationSession` does.
- **URL import lets the server's content type decide when the address's last
  segment has an unsupported extension (t-1101, #1214; recorded by t-1113).**
  `fetchDocumentFromUrl` treated any dot in the last path segment as a file
  extension, so `/docs/phones.agentMessages` was refused. A supported
  extension in the URL still wins. Otherwise the content type maps to one
  (`text/html` → `phones.agentMessages.html`), and an unmapped `text/*` falls
  back to `.txt`. This widens what imports: `/payload.js` served as
  `text/plain`, refused before as `Unsupported file type ".js"`, now imports
  as `payload.js.txt` and is read as plain text.
- **The admin chunk viewer lists a document's chunks in document order
  (t-1111).** `GET /api/v1/admin/orchestration/knowledge/documents/:id/chunks`
  sorted by `chunkKey`, which is lexicographic, so a 12-chunk section listed
  as `-0, -1, -10, -11, -2, …`. It now uses the order a download rebuilds the
  text in: `position`, else each section's chunks in numeric order. The
  response shape is unchanged.
- **`runStructuredCompletion`'s `tokenUsage.serviceTier` is set when the
  attempts were served at different tiers (t-1108).** It was left off, so a
  caller re-pricing the summed tokens with `logCost` priced a priority attempt
  at standard. It is now `'priority'` if any attempt was, else standard (no
  tier), the same rule the failure exits use. `costUsd` is unchanged: it still
  prices each attempt at its own tier.

### Security

- **An event-hook send for a customer org connects only to a checked address
  (t-1122, #1371).** `postHook` used a plain fetch, so at `multi` a customer
  org's hook URL was checked as text but not where its host resolved. Its
  sends, first attempts and retries, now go through
  `withOutboundDispatcher()` as webhook subscriptions' do; a refused address
  fails the delivery at once rather than retrying, and its `lastError` names
  no internal host. Nothing changes at `single`.

- **An MCP key stops working once its creator could no longer mint it
  (t-1132).** Beyond membership (#1358), `authenticateMcpRequest` now asks the
  mint route's own admission (`MCP_KEY_MINT_ROUTE`, via `adminRouteAdmits()`)
  for the creator's session, inside the key's org, on every request. An org
  ADMIN demoted to MEMBER, a platform ADMIN made a USER at `single`, or a fork
  policy that narrows minting refuses the key (`401`). Restoring the standing
  restores it. Rotation keeps the key's creator while they can still use it.
  A key they can no longer use passes to the rotating admin when that admin
  could use it in the key's org, and is refused with `409` otherwise, so a
  rotation brings a refused key back without changing a working key's
  identity. The rotate response returns `createdBy`, its audit row records
  `previousCreatedBy` and `createdBy`, and rotation is refused inside a
  support session, as minting is. The rule is `mcpKeyUserStanding()` in
  `lib/orchestration/mcp/auth.ts`, for a fork's own key flows. **A fork that widened or
  narrowed who may mint MCP keys** through its policy now gets the same rule
  for existing keys.

- **An MCP key stops working once its creator leaves the key's org (#1358).**
  `authenticateMcpRequest` now reads the creator's `OrgMembership` on every
  request, as an `sk_` key's owner's already is, and refuses (`401`) when it is
  gone. Re-adding the creator restores the key. A key whose creator was erased
  (`createdBy` null) is refused in every mode. The install org at `single` is
  not membership-checked. **A fork with a tool-level membership check for this**
  can drop it.

## [0.21.0] — 2026-11-26

> **Alpha release.** Twenty-eighth tagged Sunrise release. **MINOR bump**: one
> new fork seam and new public API, and no migrations. The headline is **roles
> and access** (§143): `/admin/access` shows Sunrise's role model as tables,
> and shows each viewer what they can open and, for what they can't, why.
> Also in this release:
>
> - At `multi`, a platform admin who is a member of a customer org acts there
>   as their org role (t-1032). Platform work on a customer org is done from
>   the install org, now including force-fail and bulk conversation clear
>   with `?orgId=` (t-1083).
> - An app can move its own model pins as part of a model move (t-1088).
> - Two workflow engine fixes: a step where branches meet again no longer
>   deadlocks when one of them was not taken (t-1077), and a failed-status
>   notification that can't be sent now fails the run (t-1078).
> - At `multi`, a founder's signup org is set up at sign-in (t-1084).
> - `better-auth` is pinned exactly beside `@better-auth/core` (t-1081), and
>   the workflow builder canvas moves to `@xyflow/react` 13 (t-1099).
>
> Measured against `v0.20.0`: 10 PRs merged, no direct commits, 5 issues
> closed as fixed; the suite is 1,684 files and 35,904 tests.
>
> ## What a fork has to do
>
> **No migrations, no seed changes and no new env vars.**
>
> **Run `npm install`.** It brings `@xyflow/react` 13, `@testing-library/jest-dom`
> 8 and minor and patch bumps. **When you merge `package.json`:**
>
> - keep `better-auth` exact and equal to `@better-auth/core` (both `1.7.27`),
>   bump the two in the same PR, and name neither in `overrides`.
>   `better-auth-single-core.test.ts` fails otherwise;
> - drop the `@typescript-eslint/typescript-estree@8` → `minimatch` override
>   and its `overrideReasons` entry, which Sunrise removed;
> - keep your own `version`, in `package.json` and the lockfile, if you set one.
>
> **One new fork-owned scaffold** ships empty: `lib/app/access-explainer.ts`
> (`initAppAccessExplainer()`). Take it as it is. If your authorization policy
> changes who may manage members, owners, settings or support access, restate
> those rows there with `setAccessPermission()`, or the page shows a role
> model your policy doesn't enforce.
>
> **At `multi`, a platform admin is a platform admin only in the install org.**
> In any other org they are a member of, they get the default user role and
> their membership's org role. Nothing changes at `single`. Check:
>
> - a handler that needs the account's own platform role reads `User.role`
>   from the row, not the session;
> - a policy written as `isPlatformAdmin(viewer)` now admits nothing in a
>   customer org;
> - platform work on a customer org is done from the install org, with
>   `?orgId=` where a route takes one.
>
> **Conflicts to expect,** each resolved by taking Sunrise's version unless
> said otherwise:
>
> - **`app/globals.css`:** Sunrise added
>   `@layer theme, base, components, utilities, xyflow;`. If your fork replaced
>   the file, add that line to yours, or Tailwind's preflight overrides the
>   canvas's styles.
> - **`lib/app/model-pins.ts`:** its header comment gained a mover example.
>   Keep your registrations and take the new comment.
> - **`tests/setup.ts`:** two new seam pins, for `lib/app/entitlements` and
>   `lib/app/access-explainer`. Keep your own pins and take both.
> - **`lib/i18n/messages/en.json`:** new keys under `admin.access` and
>   `admin.nav.access`.
> - **A fork page under `/admin/access/`:** `access` is now a core admin
>   section, so `registerOrgTierAdminPage()` refuses it at init. Move it.
> - **`tests/unit/app/(public)/static-pages.test.tsx`:** if you edited it to
>   pass with a shimmed or deleted marketing page, take Sunrise's version; it
>   now skips those pages in a fork (t-1085).
>
> **Your tests will flag:**
>
> - `defaults.test.ts`: it gains the new scaffold's row. Pin it; don't delete
>   it.
> - React Flow code of your own: `@xyflow/react` 13's breaking changes, listed
>   under Changed below.
>
> **Changes a build will not catch:**
>
> - A `send_notification` step with `terminalStatus: 'failed'` whose send
>   fails now ends the run failed, under `errorStrategy: 'skip'` too, where it
>   used to be recorded completed.
> - A step where several branches meet again now runs as soon as the branches
>   that were taken have finished, rather than waiting on ones that weren't.
> - An app check in `lib/app/model-pins.ts` that refuses a move while its pins
>   remain can now register a mover and let the check allow those pins.

### Changed

- **A platform admin acts in a customer org as their org role there (t-1032,
  #1177).** At `multi`, a platform admin who is a member of any org but the
  install org is now presented there as a support actor already was: the
  default user role in place of the platform role, on the principal the policy
  is asked about and on the session the handler gets, with their membership's
  role as `orgRole`. So in a customer's org they can do what that org role
  allows and no more: platform-tier routes and pages refuse them, a fork policy
  written as `isPlatformAdmin(viewer)` admits nothing, the members routes give
  them owner standing only as an OWNER of the org, and the org's entitlement
  switches limit them. Platform work is done from the install org: per-org
  backup (`?orgId=`), caps, switches and meters already work from there.
  Force-failing a customer org's run and bulk-clearing its conversations work
  from there too (`?orgId=`, t-1083), and are no longer possible from inside it. There is no
  setting: in the install org the platform role is presented, in every other
  org it is not. Nothing changes at `single`. **What a fork checks:** a handler
  that needs the account's own platform role (a fact about the account, not
  about what it may do in this org) now reads `User.role` from the row, as
  `DELETE /api/v1/users/me`'s last-admin check and
  `POST /api/v1/invitations/accept` now do. `presentedRole()`,
  `presentedSession()` and `presentSessionEntry()` (`lib/auth/support-principal.ts`)
  take the entry's `orgId` into account; new beside them is
  `withholdsPlatformRole(entry)`, the one statement of when the role is
  replaced. `sessionPrincipal()` reports `platformRoleWithheld: true` when it
  replaced it, and the maintenance bypass reads that. See
  [support-access.md](./.context/tenancy/support-access.md#a-platform-admin-who-is-a-member-t-1032).

- **The workflow builder canvas is on `@xyflow/react` 13, and Dependabot's
  open PRs are taken (t-1099).** `@xyflow/react` moves from 12.12 to 13, which
  needs React 18 or later and brings zustand 5. Sunrise needed two
  changes. The canvas's `colorMode` prop is now `forceColorMode`, which pins the
  canvas's own colour scheme to the app's theme. Without it, 13 follows a
  `.dark` / `.light` class or `data-theme` on an ancestor, and the OS setting
  when there is neither. 13's styles now sit in `@layer xyflow`, so
  `app/globals.css` declares that layer after Tailwind's, keeping React Flow's
  styles above preflight and utilities as they were when unlayered. **What a
  fork checks:** if your fork replaced `app/globals.css`, add the same `@layer`
  line. Other React Flow code of your own
  meets 13's breaking changes. `useStore` is replaced by `useNodesStore`,
  `useEdgesStore`, `useViewportStore` and the other per-slice stores.
  `useHandleConnections` and `getHandleConnections` are gone; use
  `getNodeConnections`. `nodeClickDistance` and `paneClickDistance` are gone.
  Numbers in `fitViewOptions.padding` are now pixels. `@testing-library/jest-dom` moves to 8, which supports
  vitest 5 only. The `@typescript-eslint/typescript-estree@8` → `minimatch`
  override (t-1027) is removed, because typescript-estree 8.74.0 now takes
  `minimatch ^11.0.1` itself. If your fork has its own `overrides` block, drop
  that entry when you merge.

### Added

- **Roles and access (RBAC): the access explainer page (§143 t-1091).**
  `/admin/access` leads with Sunrise's role model as tables: the platform
  roles (User, Platform admin, Support access), the organisation roles
  (Owner, Admin, Member) and what each may do in an organisation. Every core
  role is shown whatever the tenancy mode; a named-tier holder sees only
  their own tiers. Below that it
  renders `GET /api/v1/admin/access` for whoever opens it: a platform admin
  everything, an org OWNER/ADMIN their org's view, a named-tier holder their
  tiers, each with a **Your access** panel naming why each page they cannot
  open is closed. It is open to every viewer the console admits through a new
  core-only page class, `EVERY_VIEWER_ADMIN_PAGES` (with
  `isEveryViewerAdminPage()`), which `reachesAdminPage()`, and so the admin
  layout, `AdminTierGate` and the sidebar, honour; a reach of nothing (an org
  MEMBER) is still refused. A sidebar item under Management, and
  `AccessExplainerLink` (`components/admin/access-explainer/access-explainer-link.tsx`)
  on the overview, the orchestration dashboard, Members and `LockedAdminPage`.
  Its words are under `admin.access.page` and `admin.nav.access`. **What a
  fork checks:** `access` is now in `CORE_ADMIN_SECTIONS`, so
  `registerOrgTierAdminPage()` refuses a fork page under `/admin/access/`;
  move one to a section of your own. Put `<AccessExplainerLink />` on a named
  tier's landing page so its holders find the page from where they arrive.
  The endpoint's response gains, on each page, `tierLabel`, `requiresLabel`
  and `closedBy` (`'tier' | 'switch' | 'unread' | 'policy' | null`), and on `you`,
  `supportEntry`, `tierLabels`, `switchLabels` and `anySwitches`, so the
  reasons hold when an app hides `roles` or `switches` from an audience.
  See [access-explainer.md](./.context/auth/access-explainer.md#the-page).
- **Roles and access: the access explainer's read model, endpoint and app
  seam (§143 t-1090).** `GET /api/v1/admin/access` says, in the request's
  locale for its own words, every role and named tier, every entitlement switch, the org-tier
  admin pages grouped into areas with the tier and switch each needs and
  whether the caller opens it (and why not, when a switch is missing), what the
  install keeps for the platform, and the caller's own access. All of it is
  derived from the registrations that decide access, and each caller gets
  their own slice: a platform admin everything, an org OWNER/ADMIN their org's
  view, a holder of a named tier only those tiers. Anyone else is refused.
  It decides nothing. New: `buildAccessExplainer()`, `accessAudienceOf()` and the
  `AccessExplainer` view types (`lib/auth/access-explainer.ts`); the
  reach the admin layout acts on, now callable for any principal, as
  `adminReachOf()`, `orgAdminReachOf()`, `administersPlatformIn()` and
  `lockedSwitchesOf()` (`lib/auth/admin-reach.ts`), plus
  `lockedSwitchesIn()` for a caller that has already read the org's switches, with
  `requestAdminReach()` and `requestLockedSwitches()` unchanged on top; an
  optional `label` and `description` on `registerAdminTier()`, with the
  `AdminText` type (plain text or `{ message }`, a key in the app's own
  `app.` or `framework.` namespace); and a new
  seam, `lib/app/access-explainer.ts` → `initAppAccessExplainer()`, with
  `registerAccessArea()`, `registerPlatformOnlySurface()`,
  `setAccessSectionAudience()`, `registerAccessSection()`, and
  `setAccessPermission()` / `registerAccessPermission()` to restate a row of
  the role model's permission table (`CORE_ACCESS_PERMISSIONS`) where a fork's
  policy answers differently, or add one (`lib/auth/access-explainer-registry.ts`).
  The response's `model` carries that table and every core role, whatever the
  tenancy mode. It ships empty and is inert
  when empty. **What a fork checks:** if your authorization policy changes
  who may manage members, owners, settings or support access, restate those
  rows with `setAccessPermission()`. Sunrise's own words are under `admin.access` in the catalogue.
  See [access-explainer.md](./.context/auth/access-explainer.md).

- **An app can move its own model pins as part of a model move (t-1088,
  #1321).** `lib/orchestration/model-lifecycle/app-pins.ts` gains a third
  registration beside the reporter and the check: `registerModelPinMover()`
  (with `AppModelPinMover`, `AppModelPinMoveRequest`, `AppModelPinMoveAnswer`,
  `AppModelPinLeft`, `APP_MODEL_PIN_MOVE_TIMEOUT_MS` and `appModelPinsCounted()`). The move asks it
  `{ model, replacement, orgId, tx, signal }` once per org it enters, in that
  org's scope and inside the org's own transaction, after erasure's locks and
  before any row is written, so the org's app pins, agents and workflows move
  together or not at all. With a mover, an org with only the app's pins is
  entered too; one skipped for its own key is not offered to the mover. It fails closed: a mover
  that throws, runs past 30 seconds or answers badly rolls its org back and
  the org is reported `failed`. Additive results: `OrgMoveResult.appPins`
  (`{ moved, left }`), `totals.appPins`, the preview's `app.mover` and
  `app.uncounted`, the uses' `appPinsMovable` and `appPinsUncounted` (a mover
  with no reporter, or a failed report, may move uses nobody counted, so the
  move is offered), and the `app.model_pins_moved` audit row. With no mover
  registered nothing changes. **What a fork checks:** an app whose check
  refuses a move while its pins remain can now register a mover and let the
  check allow those pins. See
  [llm-providers.md](./.context/orchestration/llm-providers.md#an-apps-own-model-pins-136-t-1067).
- **`?orgId=` on force-fail and bulk conversation clear (t-1083).**
  `POST /api/v1/admin/orchestration/executions/:id/force-fail` and
  `POST /api/v1/admin/orchestration/conversations/clear` take an optional
  `orgId`, so a platform admin in the install org can unstick a customer org's
  run or clear its conversations at `multi`. The named org is checked against
  the authorization policy and must exist; the work runs inside it, its hooks
  go to its webhooks, and the audit row is written under it. Force-fail's
  ownership rule is unchanged: the run must be system-owned (a scheduled or
  triggered run) or the caller's own, so a run a customer's user started is
  still 404. Left out, the
  routes act on the org the caller is in, as before. A suspended org may be
  named on force-fail but is refused on bulk clear (409). Both stay platform-tier,
  so a platform admin inside a customer org is still refused. The rule is
  `resolveTargetOrg()` / `runInTargetOrg()` in `lib/tenancy/target-org.ts`,
  which backup export and import now share (`resolveBackupScope()` is
  unchanged in behaviour).

- **`runAsFounderRelease(userId, fn)` in `lib/tenancy/context.ts` (t-1084).**
  A debug-logged null-org system scope for releasing the signup orgs a founder
  can now act in, which at `multi` runs on every sign-in, beside
  `runAsCredentialLookup` and `runAsLivenessProbe`. It is confined to
  `lib/tenancy/lifecycle.ts` by an always-run site test
  (`tests/unit/lib/tenancy/founder-release-sites.test.ts`); a fork that needs a
  system scope elsewhere uses `runAsSystem`.

- **`OrgEntitlementsForm` tells its host when a save lands (t-1087,
  #1325).** An optional `onSaved(view)` on
  `components/admin/orgs/org-entitlements-form.tsx` gets what the server
  stored after every save and clear that lands, and isn't called when one
  fails. A host that shows the switches elsewhere can update from it instead
  of reading them again, which could reach the server before the write
  committed. An error thrown by `onSaved` isn't shown as a failed save. With
  no `onSaved` the form behaves as before.

- **A banner with the way back to the install org (t-1032).** A platform admin
  acting in a customer org as a member sees `MemberPlatformAdminBanner`
  (`components/layouts/member-platform-admin-banner.tsx`) in the admin console
  and the account area: the org, their role in it, and **Switch to** the install
  org. It is fed by `requestMemberPlatformAdmin()` (`lib/auth/admin-page-viewer.ts`).

### Fixed

- **`better-auth` is pinned exactly, and a test fails if its core splits in
  two (t-1081).** `better-auth` had a caret range beside an exact
  `@better-auth/core` pin. Each better-auth release depends on its own core at
  exactly its own version, so the next time better-auth moved past the pin (a
  lock refresh, `npm update`, or Dependabot moving only one of them), npm would
  have nested a second core under `better-auth`. The signup hooks would then
  read request state from a different store than `lib/auth/pending-signup.ts`
  writes, and an invited user's membership would be decided without their
  invitation, with only a log line to show for it. Sunrise's lock never held
  two cores, so no past membership is affected unless your fork's lock did
  (`npm ls @better-auth/core` shows it). Both are now pinned to `1.7.27`, and
  `tests/unit/lib/auth/better-auth-single-core.test.ts` (in
  `ALWAYS_RUN_TESTS`) fails unless `package.json` pins the two equal and the
  lockfile holds one core, at the root, at better-auth's version. **In a fork:**
  when you merge `package.json`, keep `better-auth` exact and equal to
  `@better-auth/core`, bump the two in the same PR, and don't name either in
  `overrides`. A Dependabot security update ignores `groups` and bumps only
  `better-auth`, as does a better-auth major. That PR fails this test until you
  move `@better-auth/core` to the same version in it.

- **A founder's signup org is set up at sign-in at `multi` (t-1084).** Its
  release and the org-created hooks' lease are raw SQL, and they ran on an
  auth hook's stack, which entered no org, so the data layer refused them: the
  org waited for the `orgCreatedHooks` job instead. They now run at sign-in or
  verification, the release in `runAsFounderRelease` and the setup inside the
  new org, so a fork's org-created hooks fire then, with the new org as their
  context.

- **A step where branches meet again no longer deadlocks the run when one of
  them wasn't taken (t-1077).** The engine waited for every edge into a step,
  so a step reachable from two guards' fail edges never ran when one guard gave
  up and the other never ran: "Workflow deadlocked: steps [...] have unmet
  dependencies". The Provider Model Audit template's
  `report_validation_failure` hit this. The engine now marks the steps a run
  will not reach as untaken, and a step counts an untaken predecessor as done.
  A step after a parallel step still waits for every branch. Retries and
  resumes (from an approval or a crash) rebuild the set; a walk position saved
  before this release still parses.

- **A run whose failure notification can't be sent is recorded failed
  (t-1078).** A `send_notification` step with `terminalStatus: 'failed'` failed
  the run only after a send that worked. Under `errorStrategy: 'skip'`, a
  refused, timed-out or thrown send was skipped and the run recorded
  completed, though it had stopped at a validation gate. It now ends failed
  with the step's reason, and the trace keeps the delivery error. A cancelled
  run still ends cancelled.

- **The static-pages test passes in a fork that has shimmed or deleted a
  marketing page (t-1085, #1317).** In a fork (once `lib/app/reserved-tiers.ts`
  declares a fork tier), `tests/unit/app/(public)/static-pages.test.tsx` skips
  the about, contact, privacy or terms page when it is a one-line re-export of
  `default` from a fork tier, or missing, since its copy is the fork's. Upstream
  nothing is skipped. See CUSTOMIZATION.md §6.

- **A fork's entitlement switches no longer fail core tests (t-1086, #1324).**
  `tests/setup.ts` now pins `initAppEntitlements` (and
  `initAppAccessExplainer`) to a no-op like the other seam inits, so a fork's
  switch with the same key as a core fixture no longer lands over it.
  `tests/unit/setup-seam-pins.test.ts` fails if a pinned init stops being
  replaced.

## [0.20.0] — 2026-11-21

> **Alpha release.** Twenty-seventh tagged Sunrise release. **MINOR bump**:
> seven new fork seams, new public API and seven migrations. The headline is
> the **commercial platform** for multi-tenant apps:
>
> - **Entitlements and meters** (§135): what an org has bought, and limits on
>   what it counts, with a platform seats limit.
> - **Self-serve signup** (§134): at `multi`, a stranger who signs up gets an
>   org of their own, an app's own setup runs for every new org, and a welcome
>   step can wait for onboarding.
> - **Orgs' own AI keys** (§137): an org can send its calls on its own vendor
>   key, under a new sealed-secrets helper whose master key can rotate.
> - **Model lifecycle** (§136): a catalogue model records its retirement, shows
>   what uses it, and moves every use to its replacement in one action.
> - **Sensitive-content routing** (§130): confidential messages are spotted,
>   and an agent's policy warns about them, blocks them or sends them to a
>   model it trusts.
> - **Interface languages** (§138): the screens an org's users and visitors
>   see, the org-settings pages and every email can be shown in another
>   language, which an app supplies.
>
> Measured against `v0.19.0`: 37 PRs merged, no direct commits, 5 issues
> closed as fixed; the suite is 1,666 files and 35,535 tests.
>
> ## What a fork has to do
>
> **Run the seven migrations** (`npm run db:migrate:deploy`), then
> **`npm run db:seed`**:
>
> - `20261117120000_confidential_content_policy` and
>   `20261117200000_confidential_model` add the confidential-content policy
>   columns, `AiProviderConfig.trustedForConfidential` and the confidential
>   model setting.
> - `20261118120000_org_provider_keys` adds the `AiOrgProviderKey` table (with
>   RLS enabled if you have run `db:tenancy:enable`) and the
>   `orgProviderKeysEnabled` setting; `20261118200000_cost_log_own_key` adds
>   `AiCostLog.ownKey`.
> - `20261119120000_provider_model_lifecycle` adds
>   `AiProviderModel.retiresAt` and `replacementId`.
> - `20261120090000_user_locale` adds `User.locale`, and
>   `20261121090000_webhook_delivery_email_locale` adds
>   `AiWebhookDelivery.emailLocale`.
> - The seed corrects Claude Haiku 4.5's id and **retires the seeded models
>   their vendors no longer serve** (Claude Opus 4, Claude Sonnet 4, o3-mini).
>   It leaves alone any row an admin has edited. It also refreshes the
>   Provider Model Audit template. Afterwards, open each retired model that
>   the config-health card names and use **Move uses**.
>
> **Run `npm install`.** It brings minor and patch bumps, next-intl 4 (new) and
> next 16.4.6. **Keep, when you merge `package.json`:**
>
> - the new `@prisma/config` → `effect` override and its `overrideReasons`, or
>   the effect alert comes back;
> - `@better-auth/core` pinned to the version `better-auth` resolves to
>   (1.7.27). If they differ, a second core is installed, and signup's
>   request state reads the wrong one;
> - the new scripts `secrets:reseal` (the key-rotation steps run it) and
>   `smoke:model-move`;
> - your own `version`, in `package.json` and the lockfile, if you set one.
>
> **Three new optional env vars**, `SEALED_SECRET_KEYS`,
> `SEALED_SECRET_ACTIVE_KEY` and `SEALED_SECRET_LEGACY_KEY`, hold the master
> keys for sealed secrets. Without them nothing changes, but orgs' own AI keys
> can't be switched on. See `.context/security/sealed-secrets.md`.
>
> **Seven new fork-owned scaffolds** ship empty:
>
> - `lib/app/entitlements.ts` and `lib/app/sealed-stores.ts`;
> - `lib/app/signup-org.ts`, `lib/app/org-created.ts` and `lib/app/welcome.ts`
>   (which ships `null`);
> - `lib/app/model-pins.ts` and `lib/app/messages.ts`.
>
> Take them as they are. A fork that already keeps what an org bought, sets
> up new orgs, or stores sealed credentials its own way can move that code
> into them.
>
> **At `multi`, a self-serve signup now gets an org of their own.** Someone who
> signs up with no invitation, or from the install org's own waitlist, lands
> as `OWNER` of a new org, where before they joined the install org as a
> `MEMBER`. To keep the old behaviour, register a resolver in
> `lib/app/signup-org.ts` that answers `{ kind: 'install' }`. `single` installs
> and invited signups are unchanged.
>
> **Conflicts to expect,** each resolved by taking Sunrise's version unless
> said otherwise:
>
> - **Text on screens and emails:**
>   - A fork that edited a screen under `app/(auth)`, `app/(public)` or
>     `app/(protected)`, an org-settings admin page (Members, Options, AI
>     keys, Support access, Waitlist), or a template in `emails/` conflicts on
>     its text. The text moved to `lib/i18n/messages/en.json`.
>   - Change wording with `overridePlatformMessages('en', …)` from
>     `lib/app/messages.ts`, not in the component.
> - **`lib/app/user-created.ts`:** Sunrise rewrote its header comment to point
>   org setup at the new seams. Keep your registrations and take the new
>   comment.
> - **A fork page under `/admin/provider-keys` or `/admin/org-options`:** both
>   are now core admin sections, so a fork page there is refused at init.
>   Move it.
>
> **Org settings keys Sunrise now owns.** A fork storing its own value under
> one of these keys must move it before taking this release. Otherwise the
> value reads as unreadable, and the first save overwrites it.
>
> - `Org.settings.entitlements`
> - `Org.settings.quotas.meters`
> - `Org.settings.locale`
> - `Org.settings.orgCreated`
> - `Org.settings.awaitingOnboarding`
> - `Org.settings.awaitingFounder`
>
> **Your type-check will flag:**
>
> - code that read the English the catalogue now holds: `ORG_ROLE_LABELS`,
>   `SETTINGS_TAB_TITLES`, `COOKIE_CATEGORIES`' `name` and `description`, and
>   `getStatusConfig()`'s words;
> - a fixture that builds a whole `PrivacyPolicy`: it needs
>   `confidentialPersonal` and `confidentialCommercial`;
> - fixtures typed with the cost types, which need the new own-key fields:
>   `CostSummary`, `UsageTotals`, `CostSummaryTrendPoint`,
>   `CostSummaryModelRow`, `CostBreakdownRow` and `CostBreakdownTotals`;
> - a full `ProviderModelUsage` or `AiProviderModel` built in a test;
> - a test double passed to `writeNewUserMemberships()`,
>   `healSignupRecord()` or `syncInstallMembershipRole()` without
>   `$executeRaw`.
>
> **Your tests will flag:**
>
> - `defaults.test.ts`: it gains the seven new scaffolds' rows. Pin them;
>   don't delete them.
> - **Mocks:**
>   - a mock of `corePrivacyAdapters()` without `classifiers: []`;
>   - a `@/lib/db/client` mock that fetches a provider for an org at `multi`:
>     it needs `aiOrgProviderKey: { findUnique: async () => null }`;
>   - a mock of `settings-resolver` or `judge-model` missing their new
>     exports;
>   - a test that mocks `isLocalProvider` with `mockResolvedValueOnce`:
>     confidential routing now asks it first.
> - **Rendering and assertions:**
>   - a fork test rendering a catalogue screen needs `next-intl` mocked, as
>     `tests/setup.ts` now does;
>   - an exact English date asserted in an email: dates use the shared named
>     formats;
>   - an exact `org.create` `data`: a new org's `settings` holds
>     `awaitingOnboarding`.
> - **A guard:** a `logCost` call outside your fork tiers without `ownKey`,
>   caught by `cost-log-own-key.test.ts`.
>
> **Changes a build will not catch:**
>
> - **Model pins** (task defaults, a workflow step's `modelOverride`) are now
>   stored as `provider::model`. Code that reads one as a model id takes
>   `pinModelId()` first. A bare id stored earlier still resolves.
> - **Credential resolvers:**
>   - a resolver in `lib/app/provider-credentials.ts` is no longer asked for
>     an org that has saved its own key while that key is in use;
>   - at `multi`, each provider fetch now also reads whether the org holds a
>     key, cached for 60 seconds.
> - **Caps and spend:**
>   - own-key spend counts towards the agent's budget only, so pass
>     `ownKey: usesOrgOwnKey(provider)` on your own `logCost` calls;
>   - `/costs/orgs`' `utilisation` is the platform's spend over the cap.
> - **Seats:** with a seats limit set, an org's own admin is refused a new
>   invitation or member past it, and `addMember()` now checks the limit
>   itself, so a fork route calling it gets the limit too.
> - **A surface that `requires` a switch:** a fork's own `canAdminister` must
>   read `scope.requires`, or every org the tier admits gets in.
> - **New orgs:** staff-created orgs start unfinished too, so once you set
>   `appWelcomeRoute`, their owner sees the welcome step once. A new org's
>   `settings` column is no longer `NULL`.
> - **The embed widget** now calls `BETTER_AUTH_URL`, whatever host served it.
> - **Text and formats:**
>   - email dates read "Nov 20, 2026, 10:00 AM UTC";
>   - an event email's subject names the brand, not "Sunrise";
>   - a schema-mode guard's failure `reason` lists every issue;
>   - the admin audit log keeps prices, token limits and dates as values.
> - **The cleanup agent's platform-owned binding** now passes over a retiring
>   model, so marking one retiring moves the binding at the next maintenance
>   pass.
>
> Each is explained under its entry below.
>
> **No feature in this release was checked on a deployed build:**
>
> - §134's and §137's ship records say that check was not run; §134's
>   done-when asked for it against a deployed `multi` build.
> - §130 and §136 were checked on a local dev server.
> - §135's and §138's records don't say.
>
> Check self-serve signup, entitlements and orgs' own keys on your own `multi`
> deployment before relying on them for real customers.
>
> **Known gap:** sunrise#1232, the issue behind §134's self-serve signup, is
> still open on GitHub although t-1062 shipped it. The orchestration admin
> pages that org admins can open stay in English.
>
> **Dependency alerts:** none open at the cut. The `effect` alert opened since
> 0.19.0 is cleared; see Security below.

### Added

- **Every email goes out in its recipient's language (§138 t-1075).** The
  templates in `emails/` and their subjects read from the catalogue's new
  `emails` namespace. Each send site works out the language from who
  receives it, in the new `lib/email/locale.ts`: `emailLocaleForUser(userId)`
  (the user's own choice, then their org's default, then `en`, in their time
  zone), `emailLocaleForOrg(orgId, { locale })` (a tag the site holds, such as
  a waitlist entry's, then the org's default) and
  `emailLocaleForAddress(email, orgId)` (an invitee's account, if they have
  one). `deliverInvitation()` takes an optional `locale` (a language the
  invitee chose before, such as a waitlist entry's), and an empty
  `inviterName` now gets the catalogue's `fallbackInviter`. `lib/email/translate.ts` has `emailTranslator(where, namespace)`,
  `emailDateTime()`, `emailDate()`, `EmailLocale` and `DEFAULT_EMAIL_LOCALE`.
  `resolveEmailTemplate(kind, props, where?)` takes the locale as an optional
  third argument and passes `locale` and `timeZone` to the template
  (`EmailLocaleProps`); `EmailTemplate<K>` takes `EmailPropsMap[K] &
  EmailLocaleProps`. `sessionOrgOf()` (`lib/tenancy/membership.ts`) is the org
  a sign-in starts a user in, without the self-heal. `sendEmail()` is
  unchanged. Dates in emails now use the shared named formats, so an English
  expiry reads "Nov 20, 2026, 10:00 AM UTC" rather than "November 20, 2026 at
  10:00 AM UTC", and the escalation subject names the priority as "High"
  rather than "high". An event email's subject names the brand instead of a
  literal "Sunrise". An event email's language is fixed on its delivery row
  when the row is created, in the new nullable `AiWebhookDelivery.emailLocale`
  (migration `20261121090000_webhook_delivery_email_locale`), and read again
  by a manual retry or DLQ replay, so an automatic retry sends the same email
  under the same idempotency key; a row from before it goes in English.
  **Fork impact:** an email override keeps working and type-checking; it gets
  `locale` and `timeZone` too, and renders in English unless it translates
  with `emailTranslator()`. A fork that edited a template in `emails/`
  conflicts on its text, which moved to `lib/i18n/messages/en.json`: change
  wording, including a subject, with `overridePlatformMessages('en', { emails:
  … })`. A fork test asserting an email's exact English date needs updating.

- **The user and public screens read their text from the catalogue (§138
  t-1073).** Every page under `app/(auth)`, `app/(public)` and
  `app/(protected)`, and the components they render, now shows the viewer's
  language. A user picks theirs in settings; a visitor who is not signed in
  gets a language switch in the public footer. `localeOptions()` and
  `nativeLocaleName()` (`lib/i18n/locale-options.ts`, server-only) list the
  languages a person may pick, each named in itself. Each validation schema a
  form shows gains a `create…Schema(t)` factory (`createPasswordSchema`,
  `createEmailSchema`, `createSignUpSchema`, `createSignInSchema`,
  `createChangePasswordSchema`, `createResetPasswordRequestSchema`,
  `createResetPasswordSchema`, `createUpdateUserSchema`,
  `createAcceptInvitationSchema`, `createContactSchema`,
  `createContactClientSchema`), and `buildWaitlistDetailsSchema()` takes an
  optional translator. `ValidationT` and `englishValidation` are in
  `lib/validations/messages.ts`. A form passes `useTranslations('validation')`.
  The exported schemas are unchanged: built from the source English, so an
  API route returns the same error text as before. ESLint now rejects English
  written into the JSX of those paths (`react/jsx-no-literals`).
  **Fork impact:** a fork that edited one of these screens conflicts on the
  text, which moved to `lib/i18n/messages/en.json`; to change wording, use
  `overridePlatformMessages('en', …)` rather than editing the component (for
  `validation.*` that changes the forms, not the text an API route returns). A
  fork test rendering one of these components needs `next-intl` mocked, as
  `tests/setup.ts` now does with the real catalogue. `authLandingLabel(default)`
  (`lib/auth-landing/route.ts`) gives `AUTH_LANDING_LABEL` in the viewer's
  language: a fork's own label as given, otherwise the translated default.
  `useSaveFailure()` shows its summary by Save ("2 fields need fixing.") in
  the viewer's language, from the new `forms.saveError` keys, and
  `invalidSave()`, `unreadableNumbers()` and `fieldCount()` take an optional
  `SaveErrorText` (default `englishSaveErrorText`, in `lib/errors/save-error.ts`).

- **A new fork seam, `lib/app/model-pins.ts` (ships empty), for the models an
  app names itself (§136, t-1067).** Fill `initAppModelPins()` with
  `registerModelPinReporter()`, asked once per org inside that org's scope for
  the app's uses of a model (`{ label, where }[]`), and/or
  `registerModelMoveCheck()`, asked with both models, every org's pins and a
  `phase` (`'preview'` on each replacement an admin picks, `'move'` just
  before the move writes), answering `{ allow: true }` or
  `{ allow: false, reason }` (both in
  `lib/orchestration/model-lifecycle/app-pins.ts`). Reported pins appear in
  `GET /provider-models/:id`'s `uses` (`appPins`, `otherOrgAppPins`,
  `appPinsUnavailable`), block the model's delete (`409 MODEL_IN_USE`, or
  `409 MODEL_USES_UNREADABLE` while a report failed), count in config
  health's retiring-model checks, and are counted per org in the move's
  preview (`orgs[].appPins`). A refusal shows in the preview (`app.refused`) and stops
  the move with 409 before any key is tested or anything is written. The check
  fails closed: one that throws, times out (2 minutes) or answers badly
  refuses, as does an init that throws. Sunrise never writes an app's pins.
  **Fork impact:** none until you fill the seam; with it empty the uses, the
  delete and the move behave as before. The ships-empty test gains a row, and
  `tests/setup.ts` pins the seam empty for every test file, like the
  `signup-org` seam.

- **An org admin sets the org's language, and the org-settings admin pages
  read from the catalogue (§138 t-1074).** Admin → Options gains a language
  picker over `PUT /api/v1/orgs/[id]/locale`; a member with no language of
  their own then sees it. Options is now shown on every install, not only one
  whose app registers an org-set switch. Members, Options, AI keys, Support
  access and Waitlist, and the parts of the admin shell an org admin sees on
  them, show the viewer's language. Staff-only pages and the orchestration
  console stay English by ruling. New schema factories for those forms:
  `createInviteOrgMemberSchema`, `buildSupportGrantSchema` and
  `createSaveProviderKeySchema` (`lib/validations/tenancy.ts`); the exported
  schemas keep the routes' English. See `.context/ui/i18n.md`, "The admin
  console". **Fork impact:** a fork that edited one of those pages conflicts
  on the text, which moved to `admin.*` in `lib/i18n/messages/en.json`.

- **An app can register its own strings and languages (§138 t-1072).** New
  fork-owned scaffold `lib/app/messages.ts` (`initAppMessages()` and the
  `AppMessages` type, shipped empty) behind the shared init gate, with
  `registerAppMessages()`, `registerAppLocale()`, `overridePlatformMessages()`,
  `appLocaleTags()`, `catalogueFor()` and `APP_MESSAGE_NAMESPACES` in
  `lib/i18n/registry.ts`. An app's strings go under the `app` (or `framework`)
  namespace, which the platform catalogue now reserves and never ships. A
  registered locale is returned by `supportedLocales()`, so users, orgs and
  visitors can choose it; a key it lacks shows in English and is logged once.
  A registered string must be valid ICU, or the init throws.
  `Messages` (`lib/i18n/catalogue.ts`) now includes `AppMessages`. A throwing
  init rolls back every registration and the platform catalogue serves. The
  registry is server-only. The tag constants and `isLanguageTag()` moved to the
  import-free `lib/i18n/tags.ts`, and `lib/i18n/locales.ts` still re-exports
  them. The `locale` field of `updateUserSchema` now checks only a tag's shape,
  so client forms do not bundle the catalogue. `PATCH /api/v1/users/me` still
  refuses an unsupported locale.
  _Fork impact:_ none required. `tests/unit/lib/app/defaults.test.ts` gains a
  row for the new seam; pin it when you fill the seam.

- **Move every use of a retiring model to its replacement in one audited
  action (§136, t-1066).** `POST /api/v1/admin/orchestration/provider-models/:id/move-uses/preview`
  and `POST …/move-uses` (platform admin; the move from the install org only),
  body `{ replacementId }`, and a **Move uses…** dialog on the model's page.
  The replacement is re-checked and must be on the same provider. Each active
  org is moved inside its own scope and transaction: agents bound to the model
  get the replacement as a new agent version (not those whose model the
  platform picks, which it moves itself), workflows get the pin in their
  draft and a new published version, and the install's task defaults, audio
  default and confidential-message model follow (the embedding pins never
  move). Every moved pin is written as `provider::model`. An org on its own key
  for the provider has the key tested against the replacement first, with a
  short message billed to that key, and is skipped if it fails; the install
  settings are then left too, since agents with no model of their own follow
  them. An org that fails rolls back alone. Audit rows: `agent.model_moved`,
  `workflow.model_moved`, `settings.model_moved` and the summary
  `provider_model.uses_moved`. New: `moveModelUses()` / `previewModelMove()` /
  `loadMoveTarget()` (`lib/orchestration/model-lifecycle/move.ts`),
  `lockRepinSubjects()` and `repinWorkflow()` (`workflows/version-service.ts`),
  `testProviderKeyOnModel()`
  (`llm/provider-manager.ts`), `workflowsMayPinWhere()`
  (`admin/global-config-usage.ts`), and `MODEL_OVERRIDE_STEP_TYPES` now
  exported from `llm/model-pin.ts`.
  _Fork impact:_ none required. A fork's own step type that takes a
  `modelOverride` is neither counted by the uses finder nor moved, as before;
  pins a fork keeps elsewhere get a seam in t-1067, still to come.

- **The interface can be shown in another language (§138 t-1071).** next-intl 4,
  without i18n routing (no URL changes), wired in `next.config.js` through
  `lib/i18n/request.ts`; `<html lang>` now carries the request's locale. The
  locale resolves from the signed-in user's choice (new nullable column
  `User.locale`, set through `PATCH /api/v1/users/me`), then the acting org's
  default (new `Org.settings.locale` key, `ORG_LOCALE_KEY`, read with
  `readOrgLocale()` and set by an org OWNER/ADMIN through the new
  `PUT /api/v1/orgs/[id]/locale`, audited as `org.locale.update`; members read
  it as `settings.locale` on `GET /api/v1/orgs/[id]`), then a visitor cookie
  (`sunrise_locale`, set through the new public `PUT /api/v1/locale`), then
  `Accept-Language`, then `en`. Sunrise ships `en` and a generated pseudo-locale
  `en-XA` for checking screens. Named date and number formats (`I18N_FORMATS`,
  `formatterFor()`) are in `lib/i18n/format.ts`. Screens are not on the
  catalogue yet. Guide: `.context/ui/i18n.md`.

- **An app can send a new org's owners and admins to a welcome step until it says
  onboarding is done (§134 t-1063).** Every org created through
  `lib/tenancy/lifecycle.ts` (staff, an app's `createOrg()`, a self-serve
  signup) is now inserted with `Org.settings.awaitingOnboarding: true`
  (`ORG_AWAITING_ONBOARDING_KEY`); a missing key reads as finished, so the
  install org and every org that already exists are finished, with no
  migration. `isOrgOnboarded()` and `markOrgOnboarded()` in the new
  `lib/tenancy/onboarding.ts` read and clear it (`readOrgOnboarded()` in
  `lib/tenancy/org-settings.ts` reads it from a settings object). A new fork
  seam, `lib/app/welcome.ts` (`appWelcomeRoute`, ships `null`), resolved and
  validated as `AUTH_WELCOME_ROUTE` in `lib/auth-landing/route.ts`: when set,
  the proxy sends a signed-in OWNER or ADMIN of an unfinished, active org who
  reaches the landing route there instead (query string kept; a plain MEMBER
  is not sent). With it `null`, nothing is read or redirected. The route may
  not be the landing route or sit on an auth route; the auth routes are now
  exported from `lib/auth-landing/route.ts` as `AUTH_ROUTES` /
  `isAuthRoutePath()`, which `proxy.ts` uses. Per-user onboarding stays the
  app's; Sunrise records it per org only.
  _Fork impact:_ none until you set the route. A new org's `settings` column
  is no longer `NULL` (it holds the key), so a query that took `NULL` to mean
  "never configured", or a test that asserts the exact `data` of
  `org.create`, sees the change. Orgs staff create (a migrating customer
  included) start unfinished too, so their owner sees the welcome step once.

- **What uses a catalogue model, and a warning when a retiring one is in use
  (§136, t-1065).** `GET /api/v1/admin/orchestration/provider-models/:id` now
  returns `lifecycle` (`state`, `replacement`) and `uses`: the agents and
  workflows using the model (the caller's org's named, other orgs' counted for
  a platform admin) and `settings`, the install settings that name it (task
  defaults marked saved or suggested, the confidential-message model, the
  active embedding model; the embedding pins marked as left to §132).
  `modelUses()` (`lib/orchestration/model-lifecycle/uses.ts`) and
  `settingsPinsFor()` (`settings-pins.ts`) compute them. A pin that names a
  model by id alone (`byIdOnly`) counts on every row with that id, and
  `uses.sharedWith` names the other providers that offer it.
  `DELETE /provider-models/:id` now also refuses (409, `details.settings`)
  while a saved setting names the model, and each list row gains
  `lifecycleState`. The edit page shows
  them, the models matrix badges a retiring or retired model, and config
  health gains `retired_model_in_use` (critical) and `retiring_model_in_use`
  (warning). `providerModelUsage()` takes an optional `{ acrossOrgs }` scope,
  marks each agent `followsPlatform`, and counts
  `otherOrgAgentsFollowingPlatform`.
  _Fork impact:_ the cleanup agent's platform-owned binding now ranks a
  retiring model after every model without a retirement date and never picks
  one past its day, so marking a model retiring moves that binding at the next
  maintenance pass (a new agent version). `followsPlatform` uses
  `bindingFollowsPlatform`, so it is true only for a definition that still
  picks its own binding. A test that builds a full `ProviderModelUsage` needs the new
  count.

- **Catalogue models record a vendor's retirement (§136, t-1064).**
  `AiProviderModel` gains two nullable columns: `retiresAt` (the day the vendor
  stops serving the model) and `replacementId` (a self-relation to its
  successor, `ON DELETE SET NULL`). Retiring / retired is derived from the date
  by `modelLifecycleState()` in `lib/orchestration/model-lifecycle/state.ts`,
  and `checkReplacement()` there is the successor rule: same provider, active,
  not itself retiring, every capability the model has.
  `PATCH /api/v1/admin/orchestration/provider-models/:id` accepts `retiresAt`
  (`YYYY-MM-DD` or `null`) and `replacementId`, and the edit page has a
  Retirement section. The audit workflow's `deactivate_provider_models`
  capability takes optional `retiresAt` and `replacedBy` (the successor's
  vendor model id) per entry: a day still to come leaves the model active, and
  a day already here deactivates it; its result gains `retiring` / `retired`
  counts and a per-model `replacementNote`. Every catalogue change now writes
  an `AiAdminAuditLog` row (entity type `provider_model`): each write the audit
  applies, and an admin's create, bulk add, edit (with old and new values)
  and delete. See
  [`.context/orchestration/llm-providers.md`](./.context/orchestration/llm-providers.md#model-lifecycle).
  _Fork impact:_ none unless you build `AiProviderModel` rows in full in your
  own tests (add the two fields) or call `deactivate_provider_models` yourself
  (entries without `retiresAt` behave as before).

- **An app chooses where a self-serve signup lands at `multi` (§134 t-1062,
  #1232).** A new fork seam, `lib/app/signup-org.ts`
  (`initAppSignupOrgResolver()`, ships empty), where an app calls
  `registerSignupOrgResolver()` from `lib/tenancy/signup-org.ts`. It is asked
  by `userCreateBeforeHook`, before the membership is written, for a signup
  with no invitation or one from the install org's own waitlist, told
  `{ email, emailVerified, name, signupMethod, waitlistEntryId }`
  (`SignupOrgRequest`), and answers `{ kind: 'own', name? }`,
  `{ kind: 'join', orgId, role? }` or `{ kind: 'install' }`
  (`SignupOrgAnswer`). A resolver that throws, runs past
  `SIGNUP_ORG_RESOLVER_TIMEOUT_MS` (5 s), answers nothing usable or names a
  missing org falls back to the install org, logged at `error`. Invited
  signups, platform staff and `single` installs are never asked. An org made
  this way is created by the new `createSignupOrg()` marked
  `Org.settings.awaitingFounder` (`ORG_AWAITING_FOUNDER_KEY`), and its
  org-created hooks (`source: 'signup'`) and platform agents run through
  `completeSignupOrg()`, after the response, once its founder is a member
  and can act there: where `REQUIRE_EMAIL_VERIFICATION` holds, when they
  verify or sign in (`completeFoundedSignupOrgs()`,
  `releaseFoundedSignupOrgs()`), with
  the `orgCreatedHooks` job releasing a missed one after
  `ORG_CREATED_FOUNDER_GRACE_MS` (15 min). `requiresEmailVerification()`
  (`lib/auth/verification-status.ts`) is the one statement of that rule. A
  resolver naming a suspended org, one at its seats limit, or another
  signup's still awaiting its founder, falls back like a missing one. With no
  app-chosen name the org is "My organisation" (`DEFAULT_SIGNUP_ORG_NAME`) with
  an `org-<random>` slug: nothing of the person is copied onto it. A new
  system-scoped `abandonedSignupOrgs` maintenance job (appended to
  `backgroundTasks`, hourly) deletes a marked org with no member that no
  user's signup record names, after `SIGNUP_ORG_ABANDONED_AFTER_MS` (1 h).
  `writeNewUserMemberships()` now answers `{ founded }`,
  `activeOrgForSession()` adds `founded`, and `writeNewUserMemberships()`,
  `healSignupRecord()` / `syncInstallMembershipRole()` take a client with
  `$executeRaw` (a transaction client has it). See
  [`.context/tenancy/identity.md`](./.context/tenancy/identity.md#self-serve-signup-an-org-of-their-own).
  _Fork impact:_ a test double passed to those three needs `$executeRaw`; a
  fork filling the seam pins one new row in
  `tests/unit/lib/app/defaults.test.ts`.

- **An app's own setup runs for every new organisation (§134 t-1061, #1270).**
  A new fork seam, `lib/app/org-created.ts` (`initAppOrgCreatedHooks()`, ships
  empty), where an app calls `registerOrgCreatedHook(key, hook)` from
  `lib/tenancy/org-created-hooks.ts` to grant a new org a provider, set its
  starting switches or anything else it needs. Every org passes through
  `createOrg()`, so the hooks run however it was made, told
  `{ orgId, slug, name, source, ownerUserId, retry, signal }`
  (`OrgCreatedContext`, `OrgCreatedSource`). `createOrg()` takes an optional
  `source` (`'admin' | 'signup' | 'app'`, default `'app'`; `'signup'` is
  the org a self-serve signup founds, made by `createSignupOrg()`). Hooks run
  after the create commits, one at a time in registration order, each bounded
  by `ORG_CREATED_HOOK_TIMEOUT_MS` (10 s) and the run by
  `ORG_CREATED_RUN_BUDGET_MS` (30 s), in the new org's scope and before
  its platform agents; one that throws or times out stays owed in
  `Org.settings.orgCreated` and a new system-scoped `orgCreatedHooks`
  maintenance job (appended to `backgroundTasks`) retries it every 15 minutes
  until it succeeds, so **hooks must be idempotent**. A run takes a lease on
  the org first, so two runs never overlap. Only orgs created after a
  hook is registered owe it. With nothing registered, creating an org writes
  what it did before.

- **`runAsLivenessProbe(fn)` in `lib/tenancy/context.ts` (#1262).** A
  debug-logged null-org system scope for the database liveness probe, beside
  `runAsCredentialLookup` and `runAsCrossOrgCount`. It is confined to
  `lib/db/utils.ts` by an always-run site test
  (`tests/unit/lib/tenancy/liveness-probe-sites.test.ts`); a fork that needs a
  system scope elsewhere uses `runAsSystem`.

- **Organisations can send their AI calls on their own vendor keys (§137,
  t-1044).** A new tenant-owned model, `AiOrgProviderKey`, holds one sealed key
  per org per provider row (sealed with `sealSecret()` for the purpose
  `org-provider-key:<orgId>:<providerConfigId>`), with a version that rises
  each time the key is replaced, a hint (its last four characters, for a key
  of 16 or more), and who saved it and when. It is isolated by
  `org_isolation`, erased with its org, listed in the org export without the key and in the subject
  export as an attribution, and registered with `npm run secrets:reseal` as
  core's first sealed store. A new orchestration setting,
  `orgProviderKeysEnabled` (off by default; the settings API refuses turning it
  on while no master key is configured), is the install's switch. At `multi`,
  `resolveProviderCredential()` now asks for the org's own key **before** the
  `lib/app/provider-credentials.ts` resolver: an org with a key for the row
  gets it under the identity `org-key:<orgId>:<keyRowId>:<version>` (so its
  client, breaker and in-flight count are its own, and a replaced key never
  reuses the old client), or `credential_unavailable` when the switch is off,
  the provider is not approved for the org, the key will not open, or the
  lookup failed. It is never moved to the install's key or handed to your
  resolver. An org with no key resolves as before, and nothing is read at
  `single`. The lookup is cached for 60 seconds per org and row; a save or
  removal clears it in the writing process. A permanent delete of a provider
  row is refused (409, `details.orgKeyCount`) while orgs hold keys for it.
  Config Health gains a critical check for the switch on with no master key.
  An org's admins save them on the page below (t-1045). See
  [`.context/orchestration/llm-providers.md`](./.context/orchestration/llm-providers.md#organisations-own-keys).
  _Fork impact:_ if you registered a credential resolver, it is no longer asked
  for an org that has saved its own key while that key is in use. At `single`
  nothing changes. At `multi`, even with the switch off and no keys saved,
  each provider fetch or reachability check for an org now also reads (cached
  for 60 seconds) whether it holds a key, and a read that fails refuses that
  org's credential rather than assume it holds none, local rows included. So a
  unit test that mocks `@/lib/db/client` and fetches a provider for an org at
  `multi` needs `aiOrgProviderKey: { findUnique: async () => null }` in its
  mock. The migration adds a table and a column, and enables RLS on the table if your install has already run
  `db:tenancy:enable`.

- **An org's admins save, test, replace and remove its AI keys themselves
  (§137, t-1045).** A new org-tier page, **AI keys** (`/admin/provider-keys`,
  shown at `multi`), over `GET /api/v1/orgs/[id]/provider-keys`,
  `PUT` / `DELETE …/provider-keys/[providerId]` and `POST …/[providerId]/test`.
  A key is tested with one cheap vendor call before it is stored, and one that
  fails is not stored (422 `KEY_TEST_FAILED`); save is refused while the switch
  is off and for a provider the org is not approved for. Who may is the
  authorization policy's decision about the new resource kind
  `org.providerKeys` (by default the org's OWNER and ADMIN acting in it), and
  on top of any policy the caller must be acting in the org, a support session
  cannot save or replace a key, and the install org is refused. Every action is
  audited with the hint, never the key. Saves and tests are capped by a new per-flow
  limiter, `providerKeyTestLimiter`, in separate buckets of 10 a minute per org
  (`RATE_LIMIT_PROVIDER_KEY_TEST`). The provider manager gains
  `testProviderKey(config, apiKey)`, which tests a key on a client it never
  caches. Every verb answers 409 `single_tenant` at `single`. See
  [`.context/orchestration/llm-providers.md`](./.context/orchestration/llm-providers.md#the-orgs-page-and-api-137-t-1045).
  _Fork impact:_ `provider-keys` joins `CORE_ADMIN_SECTIONS`, so a fork page
  registered under `/admin/provider-keys` is now refused at init. A fork policy
  that should let another org role manage keys answers `org.providerKeys` in
  `canRead`'s `unattributed` arm.

- **Spend on an organisation's own AI key is kept out of the platform's caps,
  and reported apart (§137, t-1046).** `AiCostLog` gains `ownKey` (default
  `false`), set when the call went out on the org's own key. Such a call counts
  towards its agent's monthly budget only: the org's cap and the global cap
  neither count it nor refuse it, at the provider manager's gate, in provider
  selection and in chat's check at the start of a turn, while any call the same
  turn makes on the platform's keys still meets both. The agent's budget, which
  only chat enforces, still stops its turns; outside chat nothing caps an
  own-key call. `GET /costs/summary`
  gains `ownKey: { today, week, month }`, the part of `totals` on own keys, and
  every bucket of `GET /costs/orgs` gains `ownKeyCostUsd`; the costs page, the
  per-org table and the org page show the platform's spend with own-key spend
  apart. Also new: `BudgetStatus.agentCapExceeded`, `PaidCallHold.agentCapReached`,
  an `{ ownKey }` option on `spendCapRefusal()` and `assertWithinSpendCaps()`,
  and `usesOrgOwnKey()` / `providerUsesOrgOwnKey()` on the provider manager.
  `LogCostParams` gains `ownKey`: every core `logCost` caller passes
  `usesOrgOwnKey(provider)` for the provider it called, and a new guard test
  holds every call site in the tree to that. See
  [`.context/orchestration/llm-providers.md`](./.context/orchestration/llm-providers.md#what-an-own-key-call-costs-and-which-caps-hold-it-137-t-1046).
  _Fork impact:_ `/costs/orgs`'s `utilisation` is now the platform's spend over
  the cap, which differs from `totalCostUsd / cap` once an org has own-key
  spend; nothing changes before then. `resolveProviderCredential()` now also
  answers `ownKey`, always `false` for your resolver's credentials. A test
  fixture typed as `CostSummary` or `UsageTotals` needs the new fields. Your own
  `logCost` calls should pass `ownKey: usesOrgOwnKey(provider)`; without it an
  org's own-key spend in them counts against the org's and the global caps. The
  migration adds one column with a default.

- **The cost trend and the per-model breakdowns split own-key spend too, and
  chat asks the provider a turn is routed to (§137, t-1057, t-1058).** Each
  point of `GET /costs/summary`'s `trend` gains `ownKeyCostUsd`, each `byModel`
  row `ownKeyMonthSpend`, and each row and the totals of `GET /costs` (all three
  `groupBy`s) `ownKeyCostUsd`: the part of the spend on orgs' own keys. The
  costs page's trend chart, the dashboard's 7-day chart, the per-model table and
  the local-vs-cloud panel show the platform's spend, as the cards beside them
  do: the charts say what they leave out, and the table gains an Own keys
  column. With the org's or the global cap reached, a chat turn is now answered
  when the model for confidential messages that routing moves it to is local or
  on the org's own key, rather than refused because the agent's provider is on
  the platform's key; the refusal, when there is one, comes after routing and
  still before anything is saved or sent. A fallback still does not let a capped
  turn in. `spendCapRefusal()` gains a `quiet` option, for a check made ahead of
  any call, so it is not logged as a refused one. _Fork impact:_ a test fixture
  typed as `CostSummaryTrendPoint`, `CostSummaryModelRow`, `CostBreakdownRow` or
  `CostBreakdownTotals` needs the new field. A test that mocks `isLocalProvider`
  or `providerUsesOrgOwnKey` for the agent's primary with
  `mockResolvedValueOnce` should answer by slug instead: confidential routing
  asks `isLocalProvider` first.

- **An org's AI key is tested with a call the vendor checks (§137, t-1056).**
  Saving or testing a key on `/api/v1/orgs/[id]/provider-keys` now runs the
  provider's new `testKey()` instead of its connection check. Each one sends a
  known-wrong key beside the real one and trusts a call only where the host
  fails the wrong key there. Anthropic's model list replaces a billed one-token
  message on a fixed model, so a key whose workspace cannot use that model is no
  longer refused; where the list proves nothing (a gateway behind
  `ANTHROPIC_BASE_URL`), the message is still sent. Voyage embeds one word: it
  has no model list, so until now no Voyage key could be saved, and the
  platform's own provider test failed every Voyage row (it now makes the same
  call, a token or two). An OpenAI-compatible host's model list is trusted where
  it fails the wrong key with any 4xx (Gemini and xAI answer 400); otherwise
  (OpenRouter's open list, Perplexity's missing one, a key that may only lack
  the scope to read models) a chat request no host runs is sent with each key,
  so a mistyped key is refused instead of being saved and failing on the org's
  first call. Every call is held to 15 seconds. A host that checks keys on
  neither call fails the test. `LlmProvider` gains the optional `testKey()`,
  used by `testProviderKey()`, which falls back to `testConnection()` without
  it; `KEY_TEST_TIMEOUT_MS`, `KNOWN_WRONG_KEY`, `refusesKey()`,
  `refusedForTheKey()` and `probeCall()` in `lib/orchestration/llm/provider.ts`
  are what the three use. See
  [`.context/orchestration/llm-providers.md`](./.context/orchestration/llm-providers.md#the-orgs-page-and-api-137-t-1045).
  _Fork impact:_ none required. `testKey()` is optional; a fork's own provider
  class may implement it with the same helpers.

- **Switches an org's own admins may set (§135 t-1054).**
  `registerEntitlementSwitch()` takes `setBy: 'platform' | 'org'`, defaulting
  to `'platform'`, so every switch registered today stays platform-only. An
  `'org'` switch (a beta opt-in, a free add-on) can also be set by the org's
  own admins for their own org, on a new org-tier page, **Options**
  (`/admin/org-options`, shown only when such a switch is registered), over
  new routes `GET` / `PATCH /api/v1/orgs/[id]/entitlements`. Who may is the
  authorization policy's answer about a new resource kind, `org.switches`
  (`ORG_SWITCHES_RESOURCE_KIND`): by default the org's OWNER and ADMIN while
  acting in it, so a fork's policy can narrow it. The route needs a browser
  session, refuses writes from a support session, refuses any platform-set
  key with a 403 (`details.reason: 'switch_set_by_platform'`) and writes
  nothing over a stored slice it cannot read (409, `switches_unreadable`). A
  write is audited as `org.entitlements.update` with `metadata.setBy: 'org'`.
  New: `orgSettableSwitches()`, `setOrgSwitches()`'s optional fourth argument
  `{ refuseUnreadable }` and `OrgSwitchesUnreadableError`, `API.ORGS.entitlements()`,
  and an `orgOptionsEnabled` prop on `AdminSidebar`. The platform route's
  switches now carry `setBy`, and `/admin/orgs/[id]` marks the org-set ones.
  **A new core admin section, `org-options`**, joins `CORE_ADMIN_SECTIONS` and
  `ORG_TIER_ADMIN_PAGES`: a fork with its own page under `/admin/org-options`
  must move it.
- **Show a surface an org lacks locked, with your own words (§135
  t-1053).** `registerEntitlementSwitch()` takes three new optional fields.
  `whenLacking: 'lock'` shows a nav item whose switch the org lacks with a
  lock (opening the app's message and an upgrade link, not the page) and shows
  its page locked in place of its content, rather than hiding the item and
  redirecting; nothing opens, and the routes still refuse. `refusalMessage`
  replaces the platform's sentence on the 403 and on the locked item and page.
  `upgradeUrl` (a site path or an `https://` address, checked at
  registration) is carried on the 403 as `details.upgradeUrl`. All three are
  optional and the defaults are as t-1034 shipped: hidden, the platform's
  sentence, no link. **`RegisteredEntitlementSwitch` is now its own interface**
  rather than `Readonly<Required<EntitlementSwitch>>`, with `refusalMessage`
  and `upgradeUrl` as `string | null`; code reading the four earlier fields
  is unaffected. New: `switchUpgradeUrl()`, `MAX_SWITCH_REFUSAL_MESSAGE`,
  `LockedAdminSwitch`, `lockedSwitchFor()`, `lockedAdminPageOf()`,
  `requestLockedSwitches()`, and a `lockedSwitches` prop on `AdminSidebar` and
  `AdminTierGate`. A switch is locked only when the org's switches were read
  and it is off; a failed read keeps it hidden.
- **Meters and limits: how much an org may have (§135 t-1035).** An app
  registers a meter in the same `initAppEntitlements()` seam with
  `registerMeter({ key, label, description, period, count })`
  (`lib/tenancy/entitlements.ts`): `count({ orgId, from, to })` is the app's
  own count, and `period` is `'month'` (UTC calendar month), `'standing'`
  (how many now) or a function `({ orgId, now }) => ({ from, to })` for a
  window of its own, such as a billing cycle. A failed init rolls back
  switches and meters together. `checkMeterQuota(orgId, key, { adding, now })`
  in the new `lib/tenancy/meters.ts` answers `{ allowed, used, limit, label,
  window }` and changes nothing; it counts nothing when no limit is set, and
  fails open (a count, window or limit that cannot be read answers allowed,
  and is logged). `meterLimitMessage()` and `METER_LIMIT_REASON`
  (`'meter_limit_reached'`) let an app's refusals read alike. **Seats are a
  platform meter**: members who are not platform staff plus open invitations
  that do not grant the platform `ADMIN` role, each person once
  (`countSeats()`, `invitationTakesSeat()`); an app may
  register `seats` to count them its own way. A meter's count runs as the org
  counted and across its owners, whoever asks. With a seats limit set, an
  org's own admin is refused a new invitation
  (`POST /api/v1/orgs/[id]/invitations`) and adding a member at the limit with
  a 403 carrying `details.reason: 'meter_limit_reached'`; a platform admin is
  not (`refuseOverSeatsLimit()`). Accepting an invitation, or adding someone
  who holds one, takes up the seat it held and is not refused. An app's own
  `seats` count must keep the two rules these rest on: an open invitation
  counts as the member it becomes, and platform staff take no seat. **`addMember()` now makes the member check
  itself**, after its own, so a fork's route calling it gets the limit too;
  it takes a new optional `options.seatHeld`, which invitation acceptance
  passes. Limits are stored per org at
  `Org.settings.quotas.meters` and written one key at a time with
  `writeOrgMeterLimits()` (`readOrgMeterLimits()`, `loadOrgMeterLimits()` in
  `lib/tenancy/org-settings.ts`); `writeOrgQuotas()` and the org `PATCH`'s
  `settings.quotas` now keep them rather than replacing the whole slice.
  Platform staff set them through the new platform-only
  `GET`/`PATCH /api/v1/admin/orgs/[id]/meters` (install org only at `multi`,
  audited as `org.meters.update`) and a new **Limits** section on
  `/admin/orgs/[id]` showing each meter's usage against its limit.
  **`quotas.meters` is now platform-owned:** a fork storing its own
  `settings.quotas.meters` must move it first.
- **A page, route or menu item can require an entitlement switch (§135,
  t-1034).** A `requires` option beside `tier` in the three places a surface
  declares its tier: `registerOrgTierAdminPage(pattern, { tier, requires })`,
  `withAdminAuth(handler, { tier, requires })` and `NavItem.requires`. The
  guard and the admin layout pass it to the authorization policy as
  `scope.requires`, and the default policy refuses an org admin or named-tier
  holder whose org lacks the switch; a platform admin is not limited by
  switches. The sidebar hides the item, the layout and `AdminTierGate` refuse
  the page, and a route refused for the switch answers 403 naming it by its
  label, with `details.reason: 'entitlement_required'`; one refused because
  the org's switches could not be read says so instead, with
  `details.reason: 'entitlement_unverified'`. `orgSwitchState()` reads one
  switch as `'on'`, `'off'` or `'unknown'`. `AdminReach` gains an
  optional `switchesMet`, filled only when a page requires a switch, and the
  sidebar and gate take an optional `pageRequirements`. A landing that
  requires a switch is used only where the viewer's org has it:
  `orgAdminLanding()` and `heldTierLanding()` take an optional `SwitchMet`
  predicate (meeting none when omitted), and `/admin` passes the viewer's
  reach. The roster test fails
  on a `requires` that names no registered switch, that sits beside no
  `tier`, that it cannot read (not a literal, or in a spread), or on a nav
  item whose `requires` is not its page's. A surface that declares no `requires` answers exactly as before. A
  fork that registers its own `canAdminister` should read `scope.requires`: a
  policy that ignores it opens requiring surfaces to every org the tier
  admits.

- **Sealed secrets: store a credential and read it back, under a master key
  that can rotate (§137, t-1043).** `sealSecret(plaintext, purpose)` and
  `openSecret(sealed, purpose)` in `lib/security/sealed-secrets.ts` seal with
  AES-256-GCM, bound to a purpose, and fail closed: no keyring, an unknown key,
  the wrong purpose or a changed byte throws `SealedSecretKeyMissingError` or
  `SealedSecretOpenError` (`reason`: `format`, `unknown_key`, `mismatch`), and
  nothing returns plaintext instead. Each envelope names its key
  (`v2.<keyId>.…`). The keys are three new optional env vars, checked together
  at boot: `SEALED_SECRET_KEYS` (`id:secret,…`), `SEALED_SECRET_ACTIVE_KEY`
  and `SEALED_SECRET_LEGACY_KEY`. Values in ConQuest's `secret-box.ts` format
  (`v1.…`) open unchanged under the legacy key, so an app adopting this
  reseals nothing. To retire a key, `npm run secrets:reseal` moves every
  registered store onto the active key. A new seam,
  `lib/app/sealed-stores.ts` → `initAppSealedStores()` with
  `registerSealedStore()`, is where an app says where its sealed values live.
  If it throws, every reseal is refused until it is fixed. It ships empty, so
  nothing changes until a keyring is set. Multi-tenancy design Q5 is amended:
  Sunrise will hold an org's own vendor key when the operator turns it on
  (storage arrives in t-1044). See `.context/security/sealed-secrets.md`.

- **Confidential content is spotted and shown on the trace (§130, t-1036).**
  A new privacy adapter slot, `SensitivityClassifier`, registered with
  `registerSensitivityClassifier(classifier, { timeoutMs?, replace? })` from
  `initAppPrivacyAdapters()`, says which kinds of confidential content a call
  holds, each in one of two groups: **personal** (health, an HR or legal
  matter, and the other special categories) and **commercial** (unannounced
  plans, deals, restructuring, a business in trouble, a legal dispute). Core
  registers `core.sensitivity-phrases`, a phrase list over what users wrote;
  `replace: 'core.sensitivity-phrases'` swaps it for an app's. The privacy
  stage runs the classifiers on every call in a chat turn or workflow
  execution, **in every privacy mode, `off` included**, and records the
  categories (never text) as `PrivacySummary.sensitivity`, shown on the
  conversation and execution traces. Recording alone changes nothing sent;
  the policy that acts on it is the next entry. **A fork that mocks
  `corePrivacyAdapters()` in its tests needs a `classifiers: []` field**, and
  a classifier registered in `initAppPrivacyAdapters()` that throws there
  makes the layer refuse every call, as any adapter does.
- **A per-agent policy acts on confidential content (§130, t-1037).** Each
  group has a policy, install-wide on `AiOrchestrationSettings`
  (`privacyConfidentialPersonal`, `privacyConfidentialCommercial`) with an
  agent override on `AiAgent` of the same names that only tightens: `allow`
  (record only), `warn` (send, then tell the user once per conversation),
  `approved_only` (only to a provider ticked "Trusted with confidential
  content", new `AiProviderConfig.trustedForConfidential`, or a local one),
  `local_only`, or `block`. **An upgraded install stays at `allow` for both
  and nothing it sends changes**; a new install starts at `warn` for
  Personal. `PrivacyPolicy` gains `confidentialPersonal` and
  `confidentialCommercial`, which `tightenPolicy()` and
  `privacyPolicyPatchSchema` carry, so **fork code that builds a whole
  `PrivacyPolicy` (a test fixture, say) must include them**; a resolver
  that returns a partial patch is unaffected. The privacy stage refuses a flagged call its group's policy does
  not permit, in every mode, with the new `PrivacyRefusalReason`s
  `confidential_blocked` and `confidential_not_permitted` and the code
  `privacy_confidential`; a classifier failure counts as flagged under the
  three strict policies and refuses as `confidential_unchecked`. Knowledge
  being ingested (`embedBatch`) is not classified. New exports: `isConfidentialRefusal()`
  (`privacy-stage.ts`) and `isTrustedProvider()` (`provider-manager.ts`).
  Chat leaves a refused turn, or the earlier message that held the content,
  out of later history; the embed widget now shows the warn note.
- **A confidential conversation is answered on a model the policy permits
  (§130, t-1038).** New `AiOrchestrationSettings.confidentialModelProvider`
  and `confidentialModel` (nullable, no default: **an upgrade moves
  nothing**), read as `OrchestrationSettings.confidentialModel` and set
  through the settings API as `confidentialModel: { providerSlug, model } |
  null`, which refuses a model that is not an active chat model on an active
  local or trusted provider. A chat turn, `agent_call` step or `chat_turn`
  step whose agent's provider a group's policy does not permit moves to it at
  its start: request, summariser, cost and trace use it, and it has no
  fallbacks. The conversation stays on it (`metadata.confidentialFlagged`),
  and the user is told once with a new `warning` code, `confidential_moved`.
  With none set the turn is refused, as before. A `chat_turn` step with a
  `modelOverride` is not moved. New exports: `routeConfidentialTurn()`,
  `confidentialModelProblem()` (`lib/orchestration/llm/confidential-route.ts`)
  and `confidentialRouting()` (`privacy-stage.ts`); `summarizeMessages()`
  takes an optional `model`. New config-health check `confidential_model`.
  Backups carry the setting.
- **Entitlement switches: what an org has (§135 t-1033).** A new fork seam,
  `lib/app/entitlements.ts` (`initAppEntitlements()`, ships empty), where an
  app registers the switches an org can have with
  `registerEntitlementSwitch({ key, label, description, whenNothingSet })`.
  Platform staff set them per org on `/admin/orgs/[id]` (a new section, shown
  only when an app registers a switch) or through the new platform-only
  `GET`/`PATCH`/`DELETE /api/v1/admin/orgs/[id]/entitlements`, audited as
  `org.entitlements.update`. A `PATCH` sets only the switches it names, so a
  caller cannot turn off one it did not know about, and the app's own code
  sets them the same way with `setOrgSwitches()`. A failed app registration
  is reported (`entitlementSwitchesFailed()`) rather than looking like none.
  At `multi` the write, like a caps write, comes
  only from the install org or an unbound admin API key; that rule is now one
  function, `mayChangeOrgCommercialSettings()` in
  `lib/tenancy/shared-settings.ts`, for a fork that writes either from a
  surface of its own. The app reads them with `orgHasSwitch()`,
  `loadOrgSwitches()` or `resolveOrgSwitches()` (`lib/tenancy/entitlements.ts`).
  They are stored as an `entitlements` slice in `Org.settings`,
  `{ on: [...], off: [...] }` (read with `readOrgEntitlements()` in
  `lib/tenancy/org-settings.ts`). A switch nobody set on an org gets its
  `whenNothingSet`, which is a different answer from a switch set off, so a
  switch registered later reaches an org saved before it at its default; an
  unreadable slice fails closed. Nothing refuses a request on a switch yet.
  The design's principle 8 now gives the platform the commercial mechanism
  (entitlements, meters, signup into an org of one's own) and leaves plans,
  prices and what an app counts with forks. **`entitlements` is now a
  platform-owned key of `Org.settings`:** a fork already storing its own
  `settings.entitlements` must move it to another name before taking this
  release, or its value reads as unreadable and the first save overwrites it.
  **A fork that keeps "what an org bought" in a key of its own can move it
  here**, and a fork filling the seam pins one new row in
  `tests/unit/lib/app/defaults.test.ts`.

### Changed

- **The org-settings admin components no longer export their English (§138
  t-1074).** `ORG_ROLE_LABELS` (`components/admin/members/org-role-help`) is
  removed; the words are `admin.members.roles.<role>`. In
  `components/admin/provider-keys/provider-key-states`, `stateBadge()` returns
  a catalogue `key` in place of a `label`, `stateSentence()` is replaced by
  `stateSentenceKey()`, and `SAVE_BLOCKED_SENTENCE`, `READ_ONLY_SENTENCE` and
  `testFailureSentence()` are removed (`admin.providerKeys.*`).
  `durationLabel(hours, t)` (`components/admin/support-access/support-grant-form`)
  takes the translator, and `SUPPORT_GRANT_DURATIONS` is the list of hours.
  `SUPPORT_GRANT_LEVEL_LABELS` stays, as the English for staff screens.
  The admin sidebar no longer takes `orgOptionsEnabled` (prop or
  `sectionsForCapabilities()` option): Options is always listed.
  **Fork impact:** code that read one of these fails to compile; read the
  catalogue key instead.

- **Three exports that carried the user screens' English now carry none (§138
  t-1073).** The words moved to the catalogue, and these no longer held what
  the screens show. `SETTINGS_TAB_TITLES` (`lib/constants/settings.ts`) is
  replaced by `settingsTabTitles(t)`, which builds the settings page's browser
  tab titles from `account.settings.tabTitle`. `CookieCategory` and
  `COOKIE_CATEGORIES` (`lib/consent`) lose `name` and `description`, which are
  now `cookies.categories.<id>.name|description`. `getStatusConfig()`
  (`components/status`) returns only `{ color }`, and a status's words are
  `status.indicator.<status>.label|description`. **Fork impact:** code that
  read one of these fails to compile. Read the catalogue key instead, and
  change the wording with `overridePlatformMessages('en', …)`, not the
  constant.

- **Every model pin can name its provider (§136, t-1068).** A task default
  (`AiOrchestrationSettings.defaultModels.routing|chat|reasoning`) and a
  workflow step's `config.modelOverride` now store `provider::model`, the shape
  the audio default already used, so a pin to Azure's `gpt-4o` runs on Azure
  and not on whichever provider the model registry gives `gpt-4o`. The helpers
  are in the new `lib/orchestration/llm/model-pin.ts` (`parseModelPin`,
  `formatModelPin`, `pinModelId`, `pinNames`, `pinProvider`); `audio-default.ts`
  re-exports them under its old names. `settings-resolver.ts` adds
  `getDefaultModelPinForTask()` / `...OrNull()`, and the runner, the agent
  resolver (for an agent with neither provider nor model), the `chat_turn`
  step, keyword enrichment and the retroactive review call the pinned
  provider. The conversation summariser stays on the conversation's provider:
  a routing default naming another gives way to the conversation's own model
  (`summarizeMessages` takes `conversationModel`). The settings PATCH route and
  the semantic validator check a pair against the model matrix and an active
  provider; a `chat_turn` pair is checked and counted as a use too. The default-models form, setup wizard,
  provider-detection banner, the workflow builder (its free-text model field is
  now a picker) and the built-in templates write pairs. The supervisor step and
  the retroactive review now honour `EVALUATION_JUDGE_PROVIDER` with
  `EVALUATION_JUDGE_MODEL`, and the eval defaults' provider with their model
  (`JUDGE_MODEL_PIN`; never one level's model with the other's provider). `providerModelUsage()` matches
  a pair exactly, marks each workflow `byIdOnly`, and counts
  `otherOrgWorkflowsByIdOnly`. The `embeddings` default stays a bare id: its
  provider is the fallback chain's, and the active embedding model is the
  provider-exact pin.
  _Fork impact:_ the stored shape of the defaults and of step config widens.
  Nothing stored is rewritten, and a bare id keeps resolving as before, so a
  fork's saved defaults and workflows keep working. Code that reads
  `defaultModels.<task>` or a step's `modelOverride` as a model id must take
  `pinModelId()` first; `getDefaultModelForTask()` already returns the model id
  alone, now for `audio` too. An executor that passes `modelOverride` to
  `runLlmCall` needs no change. A test that builds a full `ProviderModelUsage`
  needs the new count, and a mock of `settings-resolver` or `judge-model`
  needs the new exports where the code under test calls them.

- **At `multi`, a self-serve signup gets an org of their own instead of
  joining the install org (§134 t-1062, #1232).** Someone who signs up with no
  invitation, or from the install org's own waitlist, now lands as `OWNER` of
  a new org and their first session starts there; before, they became a
  `MEMBER` of the install org, which is the vendor's own and holds the control
  plane. This is the new default on every multi-tenant install. To keep the
  old behaviour, register a resolver in `lib/app/signup-org.ts` that answers
  `{ kind: 'install' }`. Invited signups, an org's own waitlist and the first
  human on a fresh database are unchanged, and `single` is unchanged.

- **Writing an `Org.settings` slice with the value it already holds no longer
  writes the row (§135 t-1033).** `writeOrgQuotas()`, the provider policy and
  privacy writers, the platform-agents marker and the entitlement switches all
  go through one writer, which now skips an identical write, so `Org.updatedAt`
  does not move. A fork that
  treated every call as a write (to bump `updatedAt`, say) sees fewer writes.
  A column that is not a JSON object is still replaced, as before.

### Fixed

- **A schema-mode guard's failure `reason` names every issue, not just the
  first (t-1076).** The reason is what a retry back-edge hands the producer as
  `{{vars.__retryContext.failureReason}}`. A producer with 38 problems was
  retried being told about one, and failed the same way each time. One issue
  keeps the old `Schema validation failed at <path>: <message>` line; several
  give `Schema validation failed with N issues:` and one `- <path>: <message>`
  line each, up to 50, shared out across the issues' first path segment. A fork whose prompt or parser reads that reason gets
  the longer form; `output.issues` is unchanged. The Provider Model Audit
  template now shows each analysis step that list and its own previous output
  on a retry, tells it to leave out a field it has no new value for, and no
  longer receives the legacy `costPerMillionTokens` from the Audit Models
  dialog. The `audit-proposals` schema also refuses a change whose proposed
  value is its current value, except a price restated as the pair of one that
  moves, and an empty proposed value on a field with no type check of its
  own (`description`, `bestRole`, `dimensions`, `schemaCompatible`), which
  would wipe the row's value if accepted. The dialog now sends
  `description`, `deploymentProfiles` and `quality` too, so a proposal's
  current value is read from the row. `validate_proposals` now also reads the
  web search step's output and refuses a `web_search` source whose URL is not
  one of its results, or any `web_search` source when the search was skipped:
  gpt-4o-mini cited an invented `web_search` source for a GPT-5 price change.
  It also refuses a change whose only sources are `prior_step`, which shows
  the registry's current value and cannot back changing it. Re-seed (`npm run db:seed`) to pick up the template. A copy of the audit
  workflow saved earlier keeps the old, unchecked behaviour until
  `search_provider_info` is added to its `validate_proposals` input steps.

- **The seeded model catalogue names models its vendors serve (t-1041).**
  `prisma/seeds/009-provider-models.ts` seeded Claude Haiku 4.5 as
  `claude-haiku-4.5` (Anthropic's id is `claude-haiku-4-5`), and Claude Opus
  4, Claude Sonnet 4 and OpenAI o3-mini, which their vendors no longer serve,
  so choosing any of them failed with "model not found". The seed now gives
  Haiku 4.5 its real id, and seeds Opus 4.6, Sonnet 4.6 and o3 in place of
  the other three. On an existing install a re-seed retires each
  seed-managed row for a model not served (`RETIRED_SEED_MODELS`): on
  2026-11-20, or the day already recorded; with the successor already
  recorded if it still qualifies, else its replacement here; and turned off.
  The dotted Haiku row is first moved aside (its slug gains `-not-served`) so
  the corrected row can take the slug. Anything still pinned to these models
  then shows on the model's page and in config health and moves with
  **Move uses** (§136). A row an admin has edited is left alone, and a seeded
  model whose provider and id another row already holds is skipped with a
  warning instead of failing the seed. The built-in price for Claude Opus 4.6
  (`model-registry.ts`, `anthropic.ts`) was $15 / $75 per million tokens; it
  is $5 / $25, which every Opus 4.6 call is now costed at, and o3-mini leaves
  the built-in list. **Fork impact:** run `npm run db:seed`; then open each
  retired model the config-health card names and move its uses.
- **A provider model with `vision` or `documents` can be saved again
  (t-1064).** The admin provider-model API's capability list was a copy of
  `MODEL_CAPABILITIES` that missed both when they were added, so the edit form
  refused to save any such model (most chat models) with "Invalid option". It
  now reads `MODEL_CAPABILITIES` itself, and the create, update and bulk
  routes accept every capability the form offers.

- **The admin audit log kept prices, token limits and dates as values
  (t-1064).** `logAdminAction()` redacted every field whose name ends in
  key/token whatever its value, so prices (`inputCostPerMillionTokens`), token
  limits (`maxTokens`) and rates (`rateLimitPerKey`) were stored as
  `[REDACTED]`, and stored every `Date` as `{}`. Under the key/token ending a
  number or `null` is now kept (a credential is always a string), and a `Date`
  is stored as its ISO string. `password` / `secret` / `credential` still
  redact whatever the value.

- **`/api/health` no longer reports a database outage at
  `TENANCY_MODE=multi` (#1262).** `getDatabaseHealth()` ran its `SELECT 1`
  probe with no tenant context, which the data layer refuses at `multi`, so
  the route returned 503 on every call. The probe now runs in
  `runAsLivenessProbe`, and so does `checkDatabaseConnection()`, which
  had the same fault: with no org entered it answered `false` and logged a
  failed connection to a healthy database (t-1055).

- **Phone photos are stored upright (#1152, t-1002).** `processImage`
  (`lib/storage/image.ts`) ignored the EXIF Orientation tag and dropped it on
  re-encoding, so a photo taken turned (most phone photos) was saved sideways
  with nothing left to correct it. Avatars, and any fork upload that goes
  through `processImage`, now apply the tag before the resize, and the output
  is upright and untagged. An untagged or already-upright input comes out as
  before, so a caller that pre-rotates is not turned twice. Images already
  stored stay as they are; a new upload is the fix. See
  `.context/storage/overview.md`.
- **The embed widget connects behind a reverse proxy (t-1042).**
  `GET /api/v1/embed/widget.js` baked the request's own address into the
  script, which behind nginx, Caddy, a load balancer or a local `*.test`
  proxy is the internal one the proxy forwarded to, so the widget loaded and
  never connected. It now uses the install's public URL, `getPublicUrl()`
  (`BETTER_AUTH_URL`), and reads nothing from the request, so a forged `Host`
  or `X-Forwarded-Host` cannot point a cached script at another host. A
  deployment reached on a hostname other than `BETTER_AUTH_URL` (an alias, or
  a preview that names production) now serves a widget that calls the
  configured host. See `.context/orchestration/embed.md`.
- **The agent and capability forms' blocked-save summary now follows the
  fields (t-1029).** The two tabbed forms built their own summary in
  `onInvalid` and passed it to `show()`, so after t-1013 they still kept
  "3 fields need fixing." (the agent form: its per-tab list) by Save after
  every field was fixed. `useSaveFailure()` takes a new optional `summarise`,
  a function of the errors that builds a blocked save's failure in place of
  `invalidSave`. The hook runs it on the press and again as the fields
  change; the summary goes once no field is blocked. Both forms now use it,
  with their wording unchanged. `lib/errors/save-error.ts` adds
  `hasBlockedFields()`. **A fork whose own form builds a blocked-save summary
  for `show()` gets the fix only once it moves that builder to `summarise`.**

### Security

- **The open Dependabot alert is cleared, and the open Dependabot PRs are
  taken** (t-1080). **GHSA-7589-6fvf-x4pw** (high, `effect` ReDoS in
  `Schema.TemplateLiteral`, fixed in 3.22.1) arrives through `prisma` →
  `@prisma/config` 7.10.1, the last Prisma 7 release, which pins `effect` to
  exactly 3.20.0. A new `overrides` entry, `@prisma/config` →
  `effect: "^3.22.1"`, moves it within the same major, and its
  `overrideReasons` entry says when it can go. Only the Prisma CLI loads
  `@prisma/config`, so the app's runtime was never exposed. If your fork has
  its own `overrides` block, keep this entry when you merge. better-auth
  resolves to 1.7.27, so the exact `@better-auth/core` pin moves to 1.7.27 to
  match. A fork that pins `@better-auth/core` itself must keep the two equal, or
  every better-auth adapter's peer range is unmet.

## [0.19.0] — 2026-11-13

> **Alpha release.** Twenty-sixth tagged Sunrise release. **MINOR bump**:
> three new fork seams, new public API and seven migrations. The headline is the **LLM
> privacy layer** (§127). It finds personal details in what Sunrise sends to
> an LLM vendor and, by the mode an operator picks, counts them, masks them
> and restores the reply, or refuses the call. An org or an agent can only
> tighten that mode. Orgs can also now invite people who already have
> accounts, and see their own admin history. The admin area says when missing
> config has quietly switched a feature off. Every open Dependabot alert is
> cleared. Measured against `v0.18.0`: 26 PRs merged, no direct commits, 14
> issues closed as fixed and 1 as a duplicate; the suite is 1,579 files
> and 33,361 tests.
>
> ## What a fork has to do
>
> **Run the seven migrations** (`npm run db:migrate:deploy`), then
> **`npm run db:seed`**:
>
> - `20261110120000_audit_log_acting_org` and its two backfills add
>   `AiAdminAuditLog.actingOrgId` and fill it for earlier rows.
> - `20261111120000_privacy_settings`, `20261111200000_privacy_embeddings_policy`
>   and `20261112100000_agent_privacy_mode` add the privacy settings and
>   `AiAgent.privacyMode`.
> - `20261112220000_message_embedding_retry` adds the embedding-retry columns
>   on `AiMessage`.
> - The seed refiles the Ollama embedding models from `ollama` to
>   `ollama-local`, the slug the provider form gives. It moves only rows an
>   admin has not edited, and renames no provider. Act only if you named your
>   Ollama provider `ollama` by hand **and** picked one of these models for
>   embeddings: rename the provider to `ollama-local`, or edit the model's
>   provider slug.
>
> **Run `npm install`.** Tailwind moves to 4.3.5 and `@hookform/resolvers` to
> 7, beside minor and patch bumps. **Keep, when you merge `package.json`:**
>
> - the four new `overrides` entries and their `overrideReasons`, or the alerts
>   they cleared come back;
> - the new `lockfileMetadataReasons` block, or your Lockfile metadata job
>   fails on the Tailwind bump;
> - your own `version`, in `package.json` and the lockfile, if you set one.
>
> **An existing install's LLM calls go out as before until an operator turns
> privacy on, with one exception.** The migration reads an existing install as
> `off`; a new install starts in `detect`. The exception holds in every mode,
> `off` included, so that a stricter rule can't go missing silently:
>
> - if `initAppPrivacyAdapters()` throws, every LLM call is refused until it
>   is fixed (the scaffold ships empty, so only once you register something);
> - a call whose policy resolver fails is refused. Core's own,
>   `core.scope-settings`, reads the agent's privacy mode and the org's floor,
>   so a stored value it cannot read refuses that call.
>
> **Three new fork-owned scaffolds** ship empty: `lib/app/privacy-adapters.ts`,
> `lib/app/config-health.ts` and `lib/app/admin-breadcrumbs.ts`. Take them as
> they are. A fork that built config health or breadcrumb labels itself moves
> its own into them.
>
> **Conflicts to expect,** each resolved by taking Sunrise's version unless
> said otherwise:
>
> - **`Org` and `User`** now end with two fixed back-relation zones. Keep both
>   markers, move your block of back-relations below your tier's marker, and
>   retire the ledger row for it.
> - **`lib/app/db-drift.ts`**: Sunrise rewrote its header comment. Keep your
>   registrations and take the new comment.
> - **A fork that built config health or breadcrumb labels itself** (ConQuest's
>   shape) conflicts on those files and on `components/admin/admin-header.tsx`
>   and `app/admin/layout.tsx`.
> - **A fork carrying `extraHeaders` or `idleClassName` on `<MicButton>`**
>   (`components/admin/orchestration/chat/mic-button.tsx`, t-1023) conflicts
>   there. Sunrise now has both props, so the ledger row for them can go.
> - **A fork that already moved the tenant, subject or paid-call store onto
>   `globalThis`** conflicts in `lib/tenancy/context.ts`,
>   `lib/auth/subject-context.ts`, `lib/orchestration/llm/spend-caps.ts` and
>   `lib/tenancy/process-state.ts`.
>
> **Your type-check will flag:**
>
> - a call to `scanOutput()` that uses its result directly: it is now async,
>   and takes the sent messages and `{ ignoredEntityTypes }`;
> - a method added to `LlmProvider` without a `PRIVACY_COVERAGE` entry.
>
> **Your tests will flag:**
>
> - a `User` relation without `onDelete` (the new
>   `user-relation-on-delete.test.ts`);
> - a fork line outside its zone on `Org` or `User` (`back-relation-zones.test.ts`);
> - fork models in a `prisma/schema` subfolder, which the export, org-export
>   and classification guards now read for the first time;
> - a `defaults.test.ts` that pins `lib/app/*`: it gains the three new
>   scaffolds' rows. Pin them; don't delete them.
>
> **Changes a build will not catch:**
>
> - **Forms:** a form gets the "N fields need fixing" fix only once it passes
>   `errors` to `useSaveFailure()`. UI shown only while `!save.failure` now
>   comes back without a press, because the summary clears itself.
> - **Chat clients:** handling `privacy_blocked` means also handling
>   `privacy_blocked_earlier`, `privacy_blocked_setup` and
>   `privacy_blocked_memory`.
> - **Code that resends a conversation to a provider** skips rows for which
>   `isLeftOutOfHistory(metadata)` is true. Code that reads the built messages
>   finds the user's memories as one message each, under a heading.
> - **The output guard's labels** are `pii_<type>`: `pii_credit_card` is now
>   `pii_card_number`, and a US SSN is no longer flagged.
> - **Invitations:**
>   - `POST /api/v1/orgs/[id]/invitations` now invites an existing account
>     where it answered `409 EMAIL_TAKEN`. So does `POST /api/v1/users/invite`,
>     for an invitation into an org other than the install org at the default
>     `USER` role. A client branching on that answer should drop the branch.
>   - `POST /api/auth/accept-invite` answers `409 EMAIL_TAKEN` for an address
>     with an account, where it gave a 500.
>   - A template override should use the invitation email's new `hasAccount`.
> - **Ownership:**
>   - A platform admin added to an empty org with no role now lands as
>     `MEMBER`.
>   - An `OWNER` invitation whose issuer has since lost owner standing lands
>     the invitee as `MEMBER`.
> - **Admin audit log:** a fork route that changes an org other than the one
>   it runs in passes `actingOrgId` to `logAdminAction()`.
> - **Hook deliveries:** `nextRetryAt` on a hook delivery no longer means "has
>   failed"; check `status` too.
>
> Each is explained under its entry below.
>
> **§127's deployed-build check was not run.** Its done-when asks for a
> privacy-mode call to be checked on a deployed build; that was not done before
> this release. What was run is the suite and `npm run smoke:privacy`, which
> passed locally: a chat turn and a workflow step under `pseudonymise`, against
> the dev database, through fake providers that record what they are sent. So
> no deployed build or real vendor has yet seen a masked call. Check one on your
> own deployment before turning on `pseudonymise` or stricter for real users.
>
> **Known gap:** the agent and capability forms build their own tab-aware
> summary, so after a blocked save their "N fields need fixing" still keeps
> the count from the press. That is t-1029, for the next release.
>
> **Dependency alerts:** none open at the cut. The five accepted at 0.18.0,
> and `fast-xml-parser`, opened since, are all cleared; see Security below. Dependabot's newer PR #1258 (nine production
> minor and patch bumps) is not in this release.

### Added

- **Config health: the admin area says when an optional setting has quietly
  switched a feature off (#865, t-1025).** Before, a missing LLM provider key,
  email setup or serverless pooler showed only as a log line.
  - `GET /api/v1/admin/config-health` (platform admins): a report of each
    check, presence only, never a value.
  - A card on `/admin/overview` listing unmet checks with their fix, and a
    critical-only strip on every admin page for platform admins.
  - Sunrise's checks: `llm_provider` (critical; an active provider can be
    reached, with a key or as a local provider), `email` (warning),
    `db_pooler` (warning; on Vercel only). A check that throws is reported
    `failed`, counted apart in `summary.failed`, and does not take the
    report down.
  - New fork-owned scaffold `lib/app/config-health.ts` →
    `appConfigHealthChecks`, with the `ConfigHealthCheck` type in
    `lib/config-health/types.ts`. Ships empty and is pinned in
    `defaults.test.ts`. A fork's checks run after Sunrise's.

  **A fork that built its own** at these paths (ConQuest's shape) takes
  Sunrise's files and keeps its checks in `lib/app/config-health.ts`.
- **Admin breadcrumb labels and a header slot (#1201, t-1024).** The admin
  breadcrumb no longer shows a fork's slugs and record ids as typed:
  - New fork-owned scaffold `lib/app/admin-breadcrumbs.ts` →
    `appSegmentLabels`: names for the fork's admin URL segments (it can also
    rename a core one). Ships empty and is pinned in `defaults.test.ts`.
  - `BreadcrumbProvider`, `BreadcrumbLabel` and `useBreadcrumbLabels` in
    `components/admin/breadcrumb-context.tsx`: a page names its record-id
    segment with `<BreadcrumbLabel segment={id} label={name} />`. The admin
    layout wraps the shell in the provider.
  - A segment nobody names is now title-cased (`some-section` →
    `Some Section`) instead of shown as typed, unless it has a digit (almost
    always a record id, still shown as typed). The page title still uses only
    a known label and otherwise says "Admin".
  - An empty `#admin-header-slot` beside the user actions, for a page to
    render into with `createPortal`.

  **A fork that edited `components/admin/admin-header.tsx` or
  `app/admin/layout.tsx` for this** takes Sunrise's and moves its segment
  names into `appSegmentLabels`.
- **`providerSetupMessage` on `GET /api/v1/admin/orchestration/knowledge/embedding-status`,
  and `EmbeddingSetupError` (§127 t-1011).** When embedding is set up but
  cannot run yet, the status names the step left to take, and the knowledge
  and learn pages' banner shows it in place of "add an embedding provider".
  Examples are a local provider whose model is not picked, or a picked model
  that cannot be used. `EmbeddingSetupError`, exported from
  `lib/orchestration/knowledge/embedder.ts`, is a `NoProviderConfiguredError`, so
  existing handlers still catch it; `resolveEmbeddingStatus()` gains
  `setupMessage`.

- **LLM privacy layer: a turn refused under `block` is left out of later
  history (§127, t-1014).** A refused turn's rows get the new
  `MessageMetadata.excludedFromHistory` (`'privacy_blocked'`):
  - its user message;
  - any tool-call and tool-result rows written before the refusal.

  The chat handler's history reads, the summariser and the `chat_turn` step
  leave those rows out, so the conversation can go on. They stay in the
  transcript. `chat_turn` now also leaves out error markers, as the chat
  handler always has.

  **A fork that resends a conversation's messages to a provider itself**
  should skip rows for which `isLeftOutOfHistory(metadata)`
  (`lib/orchestration/chat/message-builder.ts`) is true: error markers, and
  a refused turn's rows. Otherwise it resends the refused details and is
  refused again.
- **LLM privacy layer: a `block` caused by an earlier message, the summary
  or the assistant's setup no longer refuses every turn after it (§127,
  t-1017).**
  - `PrivacyRefusedError.found` (`PrivacyFindingLocation`:
    `{ messageCount, messageIndices }`) on a `content_blocked` refusal of a
    chat call: which messages held personal details, never what.
  - Two new chat `error` event codes, each with its own words in
    `getUserFacingError()`: `privacy_blocked_earlier` (an earlier message or
    the stored summary held them, and has been left out: ask again) and
    `privacy_blocked_setup` (the system prompt or entity context: ask an
    administrator; the user's memories are t-1018's, below). **A client
    that handles `privacy_blocked` should handle both.** `judge_call` never
    retries `privacy_blocked_setup`.
  - When only something earlier held them, the chat handler also marks with
    `excludedFromHistory` every row of each earlier exchange that held them,
    and replaces a stored summary that held them with its gap note alone,
    keeping `summaryUpToMessageId`, so the rows it covered are not read
    again.
  - `buildMessagesAndBreakdown()` also returns `sources`, where each message
    came from.
- **Message-embedding backfill: a reply whose embedding fails, or that the
  LLM privacy layer refuses, no longer holds the backfill back (§127,
  t-1016).** **Migration:** `AiMessage` gains `embeddingRetryAt` (nullable)
  and `embeddingFailures` (default 0). Any failed or refused attempt sets
  them: a 15-minute wait after the first, doubling each time, at
  most a week (`embeddingRetryDelayMs()`). `backfillMissingEmbeddings()`
  reads replies that never failed first, then due ones, and no longer leaves
  out in SQL the agents it expected the privacy stage to refuse. The
  maintenance tick counts a backfill run as work only when it embedded
  something or filled its batch: `BackfillResult` gains `filledBatch`.
- **LLM privacy layer: a memory that holds personal details no longer locks
  its user out of an agent under `block` (§127, t-1018).**
  - The memory is deleted, and the turn ends with a new chat `error` event
    code, `privacy_blocked_memory`, whose words in `getUserFacingError()`
    tell the reader to ask again. **A client that handles `privacy_blocked`
    should handle it too.**
  - **Detector contract:** `DetectedSpan` gains an optional `learned`, true
    when a detector matched a span only because it learned the value from
    elsewhere in the same text (tier C sets it on a surname or company short
    form after the full name). It is masked and refused as before; the
    location on a `block` refusal leaves it out, so a message is blamed only
    for details of its own. **A fork's detector** that learns values this
    way should set it; one that does not behaves as before.
  - `buildMessagesAndBreakdown()` sends the user's memories as a heading and
    then one system message per memory, not one message, with a new
    `memory` source (`{ kind: 'memory', memoryIndex }`) for each. **A fork
    that reads the built messages** and looks for the `[User memories]`
    block finds only the heading in that message.
- **LLM privacy layer: an agent's own mode, an org's floor and protected
  terms (§127, t-1010).** **Migration:** `AiAgent` gains `privacyMode`
  (nullable, `null` for every existing agent: inherit), a core field-registry
  field on the agent form, in config backups and agent export, and
  org-owned on a platform agent. `Org.settings` gains a platform-owned
  `privacy` slice, `{ minimumMode, protectedTerms }`, read and written with
  `readOrgPrivacy()` / `writeOrgPrivacy()` (`lib/tenancy/org-settings.ts`)
  and through the new `GET`/`PUT /api/v1/admin/orgs/[id]/privacy`
  (platform admins), with a form on the org page. Both modes only tighten:
  a call runs under the strictest of the install's mode, the agent's and the
  org's, and `off` is not a value either takes. Protected terms (people and
  organisations) reach tier B as known values. Both reach a call through
  core's first policy resolver, **`core.scope-settings`** (timeout 5 s),
  registered like every core adapter. **A fork that registers resolvers**
  gets it beside its own and cannot replace or remove it (the `core.` prefix
  is reserved and resolvers take no `replace`); its own can only tighten
  further. The protected terms are not the resolver's: the stage reads them
  itself, as it reads the user's own name. A stored agent mode or org
  slice that cannot be read refuses the call (`policy_resolver_failed`). An
  org that protects names of a type the install ignores has that type
  scanned for its calls. **What a fork's resolver and observer see
  changes:** a workflow `agent_call` or `chat_turn` step now runs its
  agent's calls in a child privacy scope carrying the agent
  (`agentPrivacyScope()`), so `PolicyInput.agentId` is set on them; at
  `single`, a call with no org in context (an admin API key's request) now
  carries the install org as `PolicyInput.orgId` and `PrivacyEvent.orgId`,
  where it carried none; and resolvers run inside the call's privacy scope,
  an unscoped call's ephemeral one included. `orgIdForCall()`
  (`lib/tenancy/context.ts`) is the org a call is governed by, shared by
  the spend caps and the privacy stage. A reply's embedding runs under its
  agent's mode, and `backfillMissingEmbeddings()` returns `skipped`, the
  replies the privacy layer refused.
- **LLM privacy layer: `pseudonymise`, `redact` and `block`, and the
  embeddings policy (§127, t-992).** The settings API, the settings page and
  a config restore now accept all five privacy modes. Under `pseudonymise`
  a chat call's message text and tool-call arguments go to the provider with
  placeholders such as `[PERSON_1]`, and the reply, streamed text and
  tool-call arguments come back from `getProvider()` restored, so callers
  and capabilities see real values and need no change. `redact` masks and
  never restores. `block` refuses a chat call with anything found, with the
  new request-fault code `privacy_blocked` (`PRIVACY_BLOCKED`, apart from
  `privacy_refused` because its remedy differs: the reader asks again
  without the details). Under `pseudonymise`, `redact` and `block` a required
  detector that fails or times out refuses a chat call rather than send
  what it missed, and a chat call made outside
  any scope is always scanned (an unscoped embedding call no longer is,
  when nothing reads the result). A call its caller abandons while the
  stage runs now throws `ProviderError` code `aborted` in every mode,
  rather than being handed back unfinished. Every exact copy of a found
  value is masked, and a token session now lives for the privacy
  scope (a chat turn, a workflow step), not one call: **a fork's
  `PrivacyTokenStrategy`** gets one `createSession()` per scope, and its
  session must keep issuing the same placeholder for a value across the
  scope's calls. **Migration:** `AiOrchestrationSettings` gains
  `privacyEmbeddingsPolicy` (`allow`, the default for every row, or
  `local_only`): under `local_only` and a mode of `pseudonymise` or
  stricter, an embedding call to a provider not marked local is refused
  (`isLocalOnlyEmbeddingRefusal()`): a reply's embedding is skipped,
  `search_knowledge_base` returns the tool error `embeddings_local_only`,
  and an upload fails with a message naming the setting. The settings page
  warns when protection is on and embeddings still go to a provider that is
  not local, or that `local_only` will refuse every embedding;
  `GET …/knowledge/embedding-status` now returns `providerIsLocal`, and
  with `?providerOnly=true` only the provider fields, without the chunk
  counts. `PrivacySummary` gains `refused` and `unresolved`. The
  output guard's identifier check now uses the privacy layer's UK rules
  (through the registry, so an app's replacement of `core.rules` applies)
  in place of its four US-centric patterns, ignores identifiers the
  conversation itself supplied (per message, standing on its own), never
  runs an `external` replacement of `core.rules`, and is async:
  `scanOutput()` returns a promise and takes the sent messages as a third
  argument and `{ ignoredEntityTypes }` as a fourth. Its labels are
  `pii_<type>` (`pii_credit_card` is now `pii_card_number`; a US SSN is no
  longer flagged). `runPrivacyDetectors()` takes `detectorIds`. See
  `.context/privacy/llm-privacy-layer.md`.

- **LLM privacy layer: the stage on every vendor call, in `detect` mode
  (§127, t-991).** **Migration:** `AiOrchestrationSettings` gains
  `privacyMode`, `privacyIgnoredEntityTypes` and
  `privacyProtectLocalProviders`. An existing install reads `off`, so
  nothing changes until an operator turns it on in the orchestration
  settings; a new install starts in `detect`. In `detect`, a `chat`,
  `chatStream`, `embed` or `embedMany` call through `getProvider`, made in a
  chat turn or a workflow run to a provider not marked local, is scanned
  locally and sent unchanged; in `detect`, a call outside both is scanned only when an observer is registered or the policy blocks on a failed detector. Per-type counts, never values, are recorded on the
  assistant message that ends the turn (`metadata.privacy`) and on each
  workflow step's trace entry (`privacy`), and shown on both traces. The
  stage refuses a call with `PrivacyRefusedError` (code `privacy_refused`, a
  request fault, with a message safe to show anyone) when it cannot say
  what the policy is: while `initAppPrivacyAdapters()` or a core adapter has
  failed (mode `off` included), the stored mode is unreadable, a policy
  resolver fails, or the stage itself throws. It also refuses when the
  policy says `block` on a failed detector. (The stricter modes are t-992's,
  above.) A method added to `LlmProvider` must now be
  classified in `PRIVACY_COVERAGE` as well as `METHOD_DISPOSITION`. A fork's
  own long-running work can enter a privacy scope with `withPrivacyScope()`
  (`lib/orchestration/privacy/scope.ts`) so its calls are counted together.
  The config backup carries the three settings. See
  `.context/privacy/llm-privacy-layer.md`.

- **LLM privacy layer: placeholders (§127, t-990).** Core now registers a
  default token strategy, `core.stateless`, which an app can replace with
  `registerPrivacyTokenStrategy()`. It issues typed, numbered placeholders
  (`[PERSON_1]`) from a fresh map per call that nothing stores; a
  replacement must write placeholders in the same `[TYPE_n]` form. New in
  `lib/privacy/pii/`: `maskText()` (which takes the declared entity types),
  `restoreText()`, `restoreValue()` (for tool-call arguments) and
  `StreamRestorer`. Nothing calls them yet, so
  behaviour is unchanged. See `.context/privacy/llm-privacy-layer.md`
  (*Placeholders*).

- **LLM privacy layer: local detection (§127, t-989).** Core now registers
  three default privacy detectors, all in-process and required:
  `core.rules` (UK and international identifiers, checksum-validated where
  the identifier has one), `core.known-values` (what the stage already knows
  about the people in a call, with variants) and `core.lists` (names,
  street addresses and companies, from bundled name lists and cues). An app
  turns one off or swaps it with
  `registerPrivacyDetector(mine, { replace: '<id>' })`, so the three ids are
  part of the seam. Nothing calls the detectors yet, so behaviour is
  unchanged. The bundled ONS name list is used under the Open Government
  Licence v3.0; its attribution, and the measured precision and recall, are
  in `.context/privacy/llm-privacy-layer.md`.

- **LLM privacy layer: the adapter seam (§127, t-988).** A new fork seam,
  `lib/app/privacy-adapters.ts` → `initAppPrivacyAdapters()`, ships empty.
  From it an app registers its own privacy adapters with
  `registerPrivacyDetector()` (with `required`, `timeoutMs` and
  `replace: 'core.<id>'`), `registerPrivacyTokenStrategy()`,
  `registerPrivacyPolicyResolver()` and `registerPrivacyObserver()`, all in
  `lib/privacy/adapters/registry.ts`; the contracts are in
  `lib/privacy/adapters/types.ts`. Nothing reads the registry yet, so
  behaviour is unchanged: the privacy stage that uses it lands in later
  §127 tasks. Unlike most seams, a throwing init is remembered as well as
  rolled back, and the stage will refuse every call until it is fixed, so
  an app's required detector or stricter policy cannot go missing
  silently. Policy resolvers get an abort signal and an optional
  `timeoutMs`.
  Offsets in a detector's spans are UTF-16 code units; an adapter wrapping
  a service that counts code points must convert. See
  `.context/privacy/llm-privacy-layer.md`.

- **`emitHookEventDurably()` in `lib/orchestration/hooks/registry.ts`
  (t-1012, #834).** It emits a hook event as `emitHookEvent()` does, and
  returns a promise that resolves once every matching hook's
  `AiEventHookDelivery` row has been written, without waiting on any delivery
  attempt. It rejects when the event was not queued for every matching hook:
  the hooks could not be loaded, a row could not be written, or the call ran
  outside an org scope. A hook deleted since this instance cached it is
  skipped, not counted as a failure. An outbox drainer marks its row sent only once the
  promise resolves, and leaves it for the next pass on a rejection. Delivery is
  at least once, so put an id in `data` a receiver can de-duplicate on.
  `emitHookEvent()` is unchanged and stays `void`. See
  `.context/orchestration/hooks.md`.

- **Fork zones for back-relations on `Org` and `User` (t-1009, #859).**
  `Org` (`prisma/schema/tenancy.prisma`) and `User`
  (`prisma/schema/auth.prisma`) now end with two fixed markers, a framework
  zone and an app zone, empty in Sunrise. A fork's back-relation lines go
  below its own tier's marker, and Sunrise never edits below the first one.
  Core's edits and a fork's are always separated by unchanged lines, so a
  sync merges without a conflict, and filling a zone is not a
  divergence-ledger row. `prisma format` already places a leaf's missing
  back-relations in the app zone. The new
  `tests/unit/prisma/back-relation-zones.test.ts` fails on a core field or
  block attribute below a marker, a fork line outside its zone, a missing
  blank line before the `@@` attributes, or a reworded marker. **On the sync
  that brings this in**, a fork that carries a block of back-relations
  resolves one conflict: keep both markers and move its block below its
  tier's marker (a framework fork's below the framework marker). Then retire
  the ledger row for it. A fork model can now relate to `User` with a Prisma
  `@relation`, its line in `User`'s app zone, in place of a plain `userId`
  with a hand-written foreign key (CUSTOMIZATION.md §5). Existing plain-FK
  models keep working.

- **A guard for `onDelete` on every relation to `User` (t-1009).**
  `tests/unit/prisma/user-relation-on-delete.test.ts` fails on a `User`
  relation, in core or any fork schema file, without `onDelete: Cascade`,
  or `SetNull` on an optional relation. Left out, Prisma uses `Restrict` on
  a required relation, which makes erasing that user throw `P2003`, and
  `SetNull` on an optional one, which keeps the rows when they may be
  personal data. The rule was a manual checklist step in
  `.context/privacy/data-erasure.md` until now. **On the sync that brings
  this in**, a fork with a `User` relation that leaves `onDelete` out, or uses
  `Restrict` or `NoAction`, sees it fail and names the relation. Pick the
  policy the failure describes.

- **An org can be shown its own admin history (t-1005, #1181).**
  `AiAdminAuditLog` gains `actingOrgId`, nullable and indexed: the org whose
  data each action changed. `logAdminAction()` sets it, in order, from a new
  optional `actingOrgId` on the entry, which a route passes when it changes
  an org it may be outside of (`/api/v1/admin/orgs/[id]` quotas and
  providers, the support-grant routes, backup export and import); then from
  the support stamp; then from the tenant context (the install org when there
  is none, as an unbound admin API key acts). A fork route that changes an org other than
  the one it runs in passes `actingOrgId`; no other fork route needs a
  change. The new
  `GET /api/v1/orgs/[id]/audit-log` and its reader
  `listOrgAuditLog(orgId, { page, limit, userId?, entityTypes? })`
  (`lib/orchestration/audit/org-audit-log.ts`) return that org's rows,
  without the IP, to its OWNER/ADMIN or a platform admin, browser session
  only. A fork's own org-tier view reads an org's history through
  `listOrgAuditLog()`, not a `runAsSystem` query. The model stays a system
  model: the column is deliberately not `orgId`, which would put it under row
  isolation. Erasing an org keeps the column (no FK). Earlier support rows
  are backfilled from `supportOrgId`, and on an install with one org every
  earlier row is backfilled to it; with more than one org, other earlier rows
  name no org. The
  support stamp (`supportGrantId`, `supportOrgId`) is unchanged.

- **An org can invite someone who already has an account, and they accept
  while signed in (t-1006, #1199).** New: `POST /api/v1/invitations/accept`
  (`{ token, email }`, a browser session signed in as the invited, verified
  address) and `POST /api/v1/invitations/decline` (token only), with their
  rules in `lib/tenancy/accept-invitation.ts`.
  `GET /api/v1/invitations/metadata` also returns `orgName`, `accountExists`,
  `accountVerified` and `newAccountOnly`. `DELETE /api/v1/admin/invitations/[email]` takes an
  optional `?orgId=<id|install>` to revoke only that org's invitation. The
  admin list items (`InvitationListItem`) gain `orgId` and `orgRole`. The `invitation` email props gain optional `orgName` and
  `hasAccount`. A fork that overrides that template should use `hasAccount` to
  ask an existing account to sign in rather than set a password.
  `checkInvitationInto()` now returns the org instead of `void`.

- **`CI_DOCKER`: a repo variable that switches off the `docker` CI job**
  (t-1019, #802). Docker Build + Stack Smoke is the slowest CI job, and until
  now a fork could only stop it by editing `ci.yml`. Unset, the job runs as
  before. **Forks:** if you deploy by other means and never ship the image,
  run `gh variable set CI_DOCKER --body off`. If you carry this clause as a fork
  edit today, take upstream's version and drop yours. See
  `.context/architecture/ci.md` Knob 7.

- **`npm run validate:changed`: `validate` with ESLint and Prettier scoped to
  the branch's changed files, now what `/pre-pr` runs** (t-1021, #863). A gate
  re-run after every review fix no longer lints and formats the whole tree.
  Every other step, the whole-program type-check included, is unchanged. The
  scope is the diff against the merge base with `origin/main` plus staged,
  unstaged and untracked files. It fails closed when it cannot resolve the base.
  A change to a lint or format config, a root `tsconfig*.json` or
  `package-lock.json` widens that tool to the whole tree. CI's `Lint & format`
  job still lints everything. Run whole-tree `validate` after a merge from main
  or upstream and before a release cut. **Forks:** if you carry your own
  `validate:changed` script or edit `/pre-pr` to call one, take upstream's and
  drop yours. Lint a file by hand only with `--cache`: a bare `eslint <file>`
  deletes `.eslintcache`, and on a large fork the next cold whole-tree lint can
  abort with exit 134.

- **Production CSP: the no-eval rule is documented and tested on the built
  header, and `server-only` modules load in unit tests** (t-1020, #864). An
  eval-using client dependency passes in development and fails only in
  production. `.context/security/overview.md` now says why, where it usually
  comes from, how to find the chunk with `npx next analyze`, and to fix the
  import rather than the policy. `vitest.config.ts` aliases `server-only` to an
  empty stub, so marking a module `import 'server-only'` no longer costs its
  tests. New tests assert the built production header, with and without a
  nonce, never contains `unsafe-eval`, and a fork listing it in
  `lib/app/csp.ts` is dropped. **Forks:** if you carry the `server-only` alias,
  its stub or the built-string test as edits, take upstream's and drop yours.
  If you carry an `ANALYZE=true` `@next/bundle-analyzer` wrap in
  `next.config.js`, it does not analyse a Turbopack build. Use
  `npx next analyze`.

### Changed

- **`@hookform/resolvers` 7** (t-1027). This is a major, but its one
  breaking change is in the typebox resolver, which now needs `typebox` 1.x.
  No zod resolver file changed between 6.0.0 and 7.0.6, so forms on
  `@hookform/resolvers/zod` behave as before. A fork using another resolver
  should read its release notes.
- **`check:lockfile` accepts a platform-metadata loss the registry made, given
  a reason; Tailwind moves to 4.3.5** (t-1028). From 4.3.4,
  `@tailwindcss/oxide-wasm32-wasi` no longer declares `cpu: ["wasm32"]`.
  Upstream did this on purpose: the WASI build is now the fallback for
  platforms with no native binary (tailwindcss#20685). So npm installs it,
  about 6.5 MB, on every platform. `check:lockfile` read the lost `cpu` as npm
  stripping metadata (#571) and failed. A loss now passes when the package's
  entry in the new `package.json` `lockfileMetadataReasons` block moves in the
  same diff, the same rule as `overrideReasons`. Entries are keyed per lost
  key, `<package name>:<key>`, so a reason for a dropped `cpu` can't also pass
  a stripped `libc`. An unexplained loss still fails, and an explained one is
  still printed with its reason. Sunrise carries one entry,
  `@tailwindcss/oxide-wasm32-wasi:cpu`. **Forks:** keep that block when you
  merge, or your Lockfile metadata job fails on the Tailwind bump. A fork
  still holding Tailwind below 4.3.4 when it merges keeps the entry, then
  edits it in the PR that finally bumps Tailwind, since a reason answers the
  diff that makes the loss.
- **The embedding provider chain no longer picks a local provider (§127
  t-1011).** With no active embedding model picked, `resolveProvider()` in
  `lib/orchestration/knowledge/embedder.ts` tries Voyage, then an
  OpenAI-compatible provider that is not `isLocal`. A local provider such as
  Ollama is used for embeddings only once one of its models is picked as the
  active embedding model and `npm run embeddings:reset` has sized the columns
  for it. Before, adding Ollama for chat made the chain embed with it at an
  assumed 1536 dimensions, which no local model makes, and every upload and
  search failed. An install whose only provider is local now gets
  `EmbeddingSetupError` saying to pick its model.
- **A picked embedding model that cannot be used no longer falls back when it
  is not 1536 wide (t-1011).** The columns were sized for it, so the chain's
  1536-dimension vectors could not be stored, and the text went to the chain's
  provider for nothing. One with no active provider of its slug, or whose
  provider has no base URL, now throws `EmbeddingSetupError`, naming it and the
  missing step. A 1536-wide pick still falls back, and so does an inactive one
  or one without the `embedding` capability, which `embeddings:reset` sizes the
  columns to 1536 for.
- **The seeded Ollama embedding models are filed under `ollama-local`**, the
  slug the provider form and setup wizard give an Ollama provider (t-1011).
  They were under `ollama`, so a picked model was silently ignored through a
  provider made by the form. `db:seed` moves rows an admin has not edited. An
  install that named its Ollama provider `ollama` by hand and picked one of
  these models renames the provider to `ollama-local`, or edits the model's
  provider slug.

- **`POST /api/v1/orgs/[id]/invitations` no longer answers `409 EMAIL_TAKEN`
  for an address with an account (t-1006, #1199).** It stores and sends the
  invitation, and answers the same whether or not the account exists. An
  existing member of the org gets `409 ALREADY_MEMBER`. A pending invitation
  into another org no longer refuses it. A pending platform invitation, or one
  that cannot be read, still does. A fork client that branched on
  `EMAIL_TAKEN` from this route should drop that branch.
- **Pending invitations are kept one per (email, org)** under the same
  `invitation:<email>` identifier (no migration). `validateInvitationToken()`
  and `getInvitationMetadata()` match the token's own row rather than the
  newest. `updateInvitationToken()` replaces only the same org's row.
  `POST /api/v1/users/invite` reads and re-sends the pending invitation in the
  org it targets (the install org when the body names none), not the newest
  for the address. It answers `409 CONFLICT` rather than write a platform invitation (a platform
  role, or the install org) and an org invitation side by side for one
  address, the mirror of the org route's refusal. Its org invitations' emails
  name the org. Acceptance, by password or
  OAuth, deletes only the row it redeemed. `deleteInvitationToken()` still
  deletes every row for the address. New helpers: `findInvitationByToken()`,
  `consumeInvitation()`, `deleteInvitationByToken()`,
  `deleteInvitationsInOrg()`, `pendingInvitationsFor()`, `invitationOrgSlot()`
  and `isPlatformInvitation()`. `InvitationRecord` gains an optional `id`.
  `POST /api/auth/accept-invite` answers `409 EMAIL_TAKEN` for an address that
  already has an account, instead of a 500 from the failed sign-up.
- **`POST /api/v1/users/invite` invites an address with an account into an
  org (t-1008).** An invitation into an org other than the install org, at
  the default `USER` role, is now stored and sent rather than refused with
  `409 EMAIL_TAKEN`, so the admin invitations table can re-send one the org
  route wrote. The email asks them to sign in, and the answer is the same
  whether or not the account exists. An existing member of that org gets
  `409 ALREADY_MEMBER`. A platform invitation (a platform role, or the
  install org) to an address with an account is still `409 EMAIL_TAKEN`.
  The org and the policy are checked before the address's membership of it
  is answered. An `OWNER` org invitation, or a resend of one, needs a platform
  admin (`403 OWNER_STANDING`), and a pending invitation the route cannot
  read refuses a new org invitation (`409 CONFLICT`), as on the org route.

### Fixed

- **`<SaveError>` no longer leaves focus on the page when a tab switch lands
  late (t-997).** After a failed save it asks a tabbed form to reveal the field
  at fault, then looks for that field over the next few frames. A field found
  in those frames can be on the tab being left. If the switch then committed
  after the last look, as on a slow device or under a busy scheduler, it
  unmounted the focused field, and focus fell to `<body>`. For two seconds
  after the reveal, `<SaveError>` now watches the form: when the field it
  focused unmounts and focus falls to the page with it, focus moves to the
  revealed field, or to the error box. Focus the person moved stays put, and
  nothing changes for a form whose switch commits in time. See
  `.context/ui/form-errors.md`, "A field on a hidden tab".
- **"N fields need fixing" now follows the fields as they are fixed (t-1013).**
  After a save the form's own validation blocked, the summary by Save kept the
  count from the press. Once every field was fixed, the field messages went
  and the summary stayed until Save was pressed again. `useSaveFailure()` takes
  a new `errors` option, the form's live `formState.errors`. With it, the count
  drops as fields are fixed and the summary goes when none are left. Each such
  update is marked with the new optional `SaveFailure.updated`, and
  `<SaveError>` doesn't move focus for it, so the field being typed in keeps
  focus. A server's failure, one from `show()` or `block()`, and an
  unreadable number still stay until the next Save. All 22 Sunrise forms that report a blocked save this
  way now pass it; the orchestration settings and webhook-subscription forms,
  which held their failure themselves, move onto `useSaveFailure` to get it. **A fork's own forms
  wired that way get the fix only once they pass `errors`.** The sign-up,
  login and both reset-password forms now call `useForm` before
  `useSaveFailure`; a fork that edited them should take that order. **Check
  any UI you show only while `!save.failure`**: a blocked save's summary now
  clears itself, so that UI comes back with no press. On sign-up, login and
  accept-invite, an earlier OAuth error did exactly that; it is now cleared or
  hidden on the first press. See
  `.context/ui/form-errors.md`, "Recipe: a react-hook-form form".
- **An embedding model whose vectors are not the expected width is refused
  with a message that names it (t-1011).** `embedText()` and `embedBatch()` throw a
  `ProviderError` with code `embedding_dimension_mismatch`, naming the model,
  both widths and the remedy, where pgvector used to refuse the insert with
  `expected 1536 dimensions, not 768`.

- **An org's first member who isn't platform staff now becomes its `OWNER`,
  whoever is in it already (t-1001, #1178).** The per-org bootstrap fired only
  for an org with no members at all, so an org a vendor's staff had joined as
  `ADMIN` gave its first real person the invitation's role (usually `MEMBER`)
  and nobody owned it. Members who are platform staff (a platform `ADMIN`, by
  account or by the role the invitation grants, or a SERVICE account) no
  longer count, and never take the bootstrap themselves. It applies on both
  ways in: an accepted invitation (`membershipForNewUser`) and `addMember`
  with no role chosen, through one rule, the new `takesFirstOwnership()` in
  `lib/tenancy/membership.ts`. Whoever grants it must hold owner standing, as
  for an explicit `OWNER`: the `addMember` actor, or an invitation's issuer
  when it is accepted (`hasOwnerStandingIn()`). The trigger is deliberately
  not "no `OWNER` yet": an org ADMIN in an org whose last owner was erased
  could then choose its next owner. Behaviour changes for a fork: a
  platform admin added to an empty org with no role now lands as `MEMBER`
  (give `OWNER` explicitly, as `POST /api/v1/admin/orgs`' `ownerUserId` does),
  and an org whose only owner is staff makes its first non-staff member an
  `OWNER` too. An explicit role on `addMember` is still honoured; whether an
  invitation's explicit `orgRole` should win is #1156.
- **An `OWNER` invitation no longer confers `OWNER` once its issuer has lost
  owner standing (t-1015, #1235).** The issuer's standing was checked only
  when the invitation was sent (`checkInvitationInto`), so an owner who
  invited a second account of theirs as `OWNER`, then was demoted or removed,
  could still have it accepted as `OWNER`. `membershipForNewUser` now asks
  the issuer's (`invitedBy`) standing again at acceptance, on both the
  existing-account and new-account paths, and a lapsed one lands the invitee
  as `MEMBER`; the invitation is still accepted. So does one whose standing
  could not be read (`undecidedMembershipsForNewUser`). A fork that issues
  `OWNER` invitations sees no change while the issuer stays an owner or a
  platform admin.
- **An event-hook delivery whose process ended before its first attempt is
  now sent (t-1012, #834).** A new `AiEventHookDelivery` row was written
  `pending` with no `nextRetryAt`, and `processPendingHookRetries()` read only
  rows that had failed once, so a serverless instance frozen or recycled
  between the write and the attempt lost the event for good. A row is now
  written holding a claim lease (`nextRetryAt` five minutes on), its first
  attempt claims it before posting, and the tick sends a `pending` row whose
  lease has run out. A manual retry's reset takes a lease too. A fork that
  reads `nextRetryAt` as "has failed and will be retried" should check
  `status` as well. Rows written before this release are not swept up.

- **Schema guards read every subfolder of `prisma/schema` and share one tier
  rule (t-1009).** Prisma loads `.prisma` files from subfolders, but the
  schema guards (subject-access and org export, stale writers, tenancy and
  owner classification, and others) only read the top level. A fork model in
  `prisma/schema/app/widgets.prisma` was never checked, so a `User`-linked
  model there could ship missing from the subject-access export with the
  suite green. Every guard now reads the schema through
  `scripts/ci/schema-files.ts`, which walks the whole tree and holds the one
  tier rule: `CORE_SCHEMA_FILES` is core, a top-level file or folder named
  `framework` or `framework-*` is the framework tier, and any other file is
  the app tier.
  **On the sync that brings this in**, a fork keeping models in a subfolder may
  see the export, org-export or classification guards fail on them for the
  first time. Declare them the way the failure says.

- **A capability sees the org its chat turn runs in, at `TENANCY_MODE=multi`
  (#1138).** The capability dispatcher is one `globalThis` instance, built in
  the instrumentation module graph at boot, but the tenant context it read was
  a module-level `AsyncLocalStorage`, one per graph. So a capability's queries
  read an empty store and threw "No tenant context". The tenant context, the
  subject context and the paid-call hold now each live on `globalThis`
  (`sunriseTenantContext`, `sunriseSubjectContext`, `sunrisePaidCallHold`),
  with their exports unchanged. All three move together: sharing only the
  tenant store would have left the subject store answering `none` in the
  dispatcher's graph, an over-wide read in place of a loud failure. If your
  fork already patched these stores onto `globalThis` under the same keys,
  resolve the store declarations in `lib/tenancy/context.ts`,
  `lib/auth/subject-context.ts` and `lib/orchestration/llm/spend-caps.ts` by
  taking upstream's, and take upstream's rows for those three files in
  `lib/tenancy/process-state.ts`, whose holder names its test checks.
  `tests/unit/lib/tenancy/context-shared-store.test.ts` loads each module
  twice to prove it.

### Security

- **All six open Dependabot alerts cleared** (t-1027). Four needed a new
  `overrides` entry, because the latest release of the package that brings
  them in still pins the vulnerable copy. Each entry's `overrideReasons` says
  when it can go. If your fork has its own `overrides` block, keep these four
  when you merge.
  - **GHSA-mrhx-c7xc-m3w5** (high, zod memory exhaustion). An old zod 4.1.11
    arrives through `@vercel/blob` → `@vercel/oidc` 3 → `@vercel/cli-config`
    0.2.0. The override `@vercel/cli-config` → `zod: "$zod"` gives it the app's
    zod, which is the same major.
  - **GHSA-rj75-hqrm-r3gf** (medium, postcss-selector-parser).
    `@tailwindcss/typography` pins 6.0.10 exactly; it is overridden to
    `^6.1.5`. The parser only runs at build time, on the app's own CSS.
  - **GHSA-gcqx-w48m-w2h4** (low, deepmerge, which has no fixed release). It
    came in through `@react-email/components`' exact pin of
    `@react-email/render` 2.0.6. The override hands components the app's own
    `@react-email/render` (now `^2.3.1`), whose `html-to-text` 10 no longer
    uses deepmerge.
  - **GHSA-g3hv-75wg-m249** (medium, minimatch). `typescript-eslint`'s copy is
    overridden to `^11.0.1`. It is used by the linter only.
  - **GHSA-3g3m-2fjr-6pw4** (medium, glob): fixed by `react-email` 6.11.8.
  - **GHSA-474x-hrwr-fgx4** (low, fast-xml-parser): fixed by 5.12, which
    arrives through `epub`.

## [0.18.0] — 2026-11-09

> **Alpha release.** Twenty-fifth tagged Sunrise release. **MINOR bump**: one
> new seam and one security fix. A fork can now open some admin pages to
> people narrower than an org admin, through a named tier it registers, such as
> an agency given a client's design pages and nothing else. Every form now
> posts, so a form submitted before the page loaded no longer puts its fields,
> passwords included, in the URL. Measured against `v0.17.1`: 2 PRs merged, no
> direct commits, 1 issue closed; the suite is 1,531 files and 31,904
> tests.
>
> ## What a fork has to do
>
> **No migration, seed or dependency change.** Beside the version bump, the
> merge edits the admin layout, sidebar and tier gate, the admin-tier and
> authorization modules, and every core `<form>`. **Keep your own `version`**
> in `package.json` and the lockfile if you set one.
>
> **A fork that edited `app/admin/layout.tsx` resolves that file by hand.** The
> layout no longer works out the viewer's tier itself: it asks
> `requestAdminReach()` once and judges each page with `reachesAdminPage()`.
> Keep core's version and carry your edit onto it, with a divergence-ledger
> row.
>
> **Your `validate` will flag** every `<form>` without `method="post"`, in your
> components as in core's. Add it. A form whose fields belong in the URL, such
> as a search box, takes `{/* form-method-ignore: <why> */}` on the line above
> it.
>
> **Your type-check will flag:**
>
> - A layout that renders `<AdminSidebar>` or `<AdminTierGate>` with
>   `viewerTier`. Pass `reach={await requestAdminReach()}` instead, and
>   `namedTierPages={namedTierAdminPages()}` beside `orgTierPages`.
> - A call to `viewerReaches()`, which is gone. Use `reachesTier(reach, tier)`.
>
> **Your tests will flag** `tests/unit/lib/app/defaults.test.ts`, if you
> pinned the `lib/app/admin-tier.ts` row: it gains a `namedAdminTiers()` line.
> Pin it; don't delete the row.
>
> **Changes a build will not catch:** if you replaced `canAdminister`, a named
> tier now reaches it as `scope.tier`. Nothing changes until a fork registers
> a tier, but once one does, a policy that answers only `'org'` and
> `'platform'` decides that tier too. Delegate to
> `DEFAULT_AUTHORIZATION_POLICY` for the tiers you don't answer.
>
> **Dependency alerts accepted for this release:** the same five as 0.17.0.
> This release takes no dependency change.
>
> - `zod` < 4.6.6 (high), under `@vercel/blob`, which still accepts only
>   `@vercel/oidc` 3.x. That copy reads the Vercel CLI's own config files on
>   disk, not untrusted input.
> - `postcss-selector-parser` (moderate), under `@tailwindcss/typography`. It
>   parses only the app's own CSS, at build time.
> - `glob` and `minimatch` (moderate), under `react-email`'s command-line tool,
>   and `minimatch` under `typescript-eslint` too. Neither runs in the app.
> - `deepmerge` (low), under `@react-email/components`. It merges the
>   renderer's own options, not user input.

### Added

- **A fork can open some admin pages to people narrower than an org admin
  (t-999, #1180).** Until now an admin page opened to the platform's admins,
  or also to the org's OWNER/ADMIN, and nothing in between. So a client's
  agency could not be given the client's design pages without making them an
  admin of the whole org. `registerAdminTier(name, { holds, landing? })` in
  `lib/auth/admin-tier.ts`, called from `initAppOrgTierAdminPages()`,
  registers a named tier and says who holds it in the entered org. Declare it
  where you declare `'org'`: `registerOrgTierAdminPage(pattern, { tier })`,
  `withAdminAuth(handler, { tier })` and `NavItem.tier`. The default policy
  admits the org's OWNER/ADMIN to a named-tier surface as to an `'org'` one,
  and the tier's holders to that tier's surfaces only: no `'org'` surface, no
  platform one, no other tier's. A tier nobody registered admits nobody. The
  layout now asks the policy once per tier and judges each page by its own
  tier; `/admin` sends a holder to their tier's `landing`, or else its first
  page with no `[x]` segment. The roster test
  checks named tiers as it checks `'org'`. Behaviour-neutral until a fork
  registers one. **Forks:** if you replace `canAdminister`, a named tier
  arrives as `scope.tier`; delegate to `DEFAULT_AUTHORIZATION_POLICY` for
  tiers you do not answer. If you pinned the `lib/app/admin-tier.ts` row in
  `tests/unit/lib/app/defaults.test.ts`, it gains a `namedAdminTiers()` line.
  See `.context/auth/authorization.md` ("Named tiers").

### Changed

- **`<AdminSidebar>` and `<AdminTierGate>` take `reach` instead of
  `viewerTier`, and an optional `namedTierPages` (t-999).** `reach` is what
  the layout's new `requestAdminReach()` (`lib/auth/admin-page-viewer.ts`)
  returns: `'platform'`, or the tiers the policy admitted the viewer to.
  **Forks:** a fork that renders its own admin layout passes
  `reach={await requestAdminReach()}` where it passed `viewerTier`, and
  `namedTierPages={namedTierAdminPages()}` beside `orgTierPages`.
  `adminPageViewerTier()` is unchanged.

### Removed

- **`viewerReaches()` from `lib/auth/admin-tier.ts` (t-999).** Nothing read it
  once the gate and sidebar moved to `reachesTier()`. A fork that called it
  uses `reachesTier(reach, tier)` instead.

### Security

- **A form submitted before the page had loaded put its fields in the URL
  (t-998).** A server-rendered `<form>` with an `onSubmit` and no `method` is a
  working HTML form until React attaches, so a press on a slow load, with a
  script blocked, or with JavaScript off was a GET carrying every named field,
  passwords and reset tokens included. Those URLs reach browser history and the logs of any
  host, CDN or proxy in front of the site. Every `<form>` now sets
  `method="post"`, and the sign-in, sign-up, reset, invitation, password,
  contact and waitlist forms tell someone with no JavaScript that they can't
  work. **Forks:** `npm run check:save-errors`, part of `validate`, now fails a
  `<form>` without `method="post"`, so add it to your own forms. A form whose
  fields belong in the URL, such as a search box, takes
  `{/* form-method-ignore: <why> */}` on the line above it. See
  `.context/ui/form-errors.md`.

## [0.17.1] — 2026-11-06

> **Alpha release.** Twenty-fourth tagged Sunrise release. **PATCH bump**: one
> test-harness fix and no production change. A test that asserted focus
> straight after an awaited query could fail at random, and one did on `main`
> at the 0.17.0 cut. Any fork test copied from that pattern carries the same
> race, so a fork's CI can fail on code nobody touched. Measured against
> `v0.17.0`: 1 PR merged, no direct commits, no issues closed; the suite is
> 1,529 files and 31,789 tests.
>
> ## What a fork has to do
>
> **Merge it.** No migration, seed, dependency or public-surface change. Beside
> the version bump, the merge edits `tests/setup.ts`, adds
> `tests/helpers/flush-react-effects.ts` and its test, and adds a note to two
> docs. **Keep your own `version`** in `package.json` and the lockfile if you
> set one. **A fork that edited `tests/setup.ts` resolves that file by hand:**
> keep the new block, including its import from
> `@testing-library/react/pure`. The main entry registers Testing Library's
> cleanup on import, which from that file would restore spies before unmount
> in every DOM test.
>
> **Dependency alerts accepted for this release:** the same five as 0.17.0.
> This release takes no dependency change.
>
> - `zod` < 4.6.6 (high), under `@vercel/blob`, which still accepts only
>   `@vercel/oidc` 3.x. That copy reads the Vercel CLI's own config files on
>   disk, not untrusted input.
> - `postcss-selector-parser` (moderate), under `@tailwindcss/typography`. It
>   parses only the app's own CSS, at build time.
> - `glob` and `minimatch` (moderate), under `react-email`'s command-line tool,
>   and `minimatch` under `typescript-eslint` too. Neither runs in the app.
> - `deepmerge` (low), under `@react-email/components`. It merges the
>   renderer's own options, not user input.

### Fixed

- **A test can assert what a passive effect did straight after an awaited
  query (t-995).** `findBy…` resolves on the commit that shows an element, and
  `<SaveError>` moves focus in a passive effect after that commit, so
  `expect(alert).toHaveFocus()` could run first and find focus on `<body>`.
  `tests/setup.ts` now ends every `findBy…`, `waitFor` and user-event call by
  running React's pending passive effects, so a fork's copied tests of that
  shape are covered without being edited. **Focus that lands on a timer or an
  animation frame isn't covered**, such as a field on a hidden tab: a test of
  that still needs `waitFor`. With React's scheduler slowed by 30ms, 70 focus
  tests failed before the fix and 1 after, `follows a tab switch that lands
  after its first look` in `tests/unit/components/forms/save-error.test.tsx`.
  *Corrected in 0.19.0:* this note first called that test "built on exact
  frame timing". It was exposing a real defect: a tab switch that commits
  after `<SaveError>`'s last look left focus on `<body>`, which 0.19.0 fixes
  (t-997). CPU load alone never reproduced the failure, so the slowed
  scheduler stands in for what CI hit. `<SaveError>`
  itself is unchanged: **don't move its focus to a layout effect**, which loses
  focus to a closing dialog's trap (`.context/ui/form-errors.md`).

## [0.17.0] — 2026-11-05

> **Alpha release.** Twenty-third tagged Sunrise release. **MINOR bump**. It
> adds a pre-launch waitlist a fork switches on (§125): join, confirm, leave,
> an admin page, invites, and the Art. 15 / 17 wiring. Every form now shows a
> failed save the same way, beside Save (§124). Evals can judge an agent that
> works through its tools: graders see each tool call's outcome, and a fork
> can set up and inspect every case. Forks get new seams for security headers
> (third-party origins, and framable pages), tenancy classification and read
> rules in the owner layer. A crashed workflow run now resumes where it had
> got to, and Vercel Blob reads files back and holds private ones. Measured
> against `v0.16.0`: 27 PRs merged, no direct commits, 20 issues closed (17
> fixed here, 3 fixed in earlier releases); the suite is 1,528 files and 31,782 tests.
>
> ## What a fork has to do
>
> **Six migrations, no seed.** Three only add the waitlist's three new tables
> and their columns. On an install whose tenancy switch is already on, they
> also enable and force RLS on those tables, so there is nothing to re-run. The
> other three change existing tables, adding nullable columns or columns with a
> constant default, so none rewrites a table:
> `20261031130000_execution_walk_state` (`ai_workflow_execution`),
> `20261031170000_running_step_attempt` (`ai_workflow_running_step`) and
> `20261104120000_waitlist_erasure_receipt` (`data_erasure_receipt`). That last
> one also makes `subjectUserId` nullable and adds a CHECK, which reads the
> table once.
>
> **Set `CRON_SECRET` if a cron calls the maintenance tick.** Use a random
> value of at least 32 characters, not an `sk_` key, and revoke the old cron
> key, so an idle tick stops querying the database. A fork that already sets
> `CRON_SECRET` for its own cron routes now also lets that value run the tick.
>
> **Re-check hooks that trust `viaInvitation`.** A hook that granted anything
> on it should be checked against accounts created before this release (see
> Security).
>
> **Move what you carry into the new seams, then take core's files:**
>
> - Models you added to `SYSTEM_MODELS` or `GLOBAL_CONFIG_MODELS` go in
>   `lib/app/tenancy-classification.ts`.
> - A carried `frame-ancestors` seam goes in `lib/app/frame-ancestors.ts` and
>   `lib/app/frameable-paths.json`. A copy of `nginx.conf`'s
>   `X-Frame-Options: SAMEORIGIN` should go too.
> - Script, service and audio origins go in `lib/app/csp.ts`; keep
>   `appFrameSrc` last in the file. `appScriptSrc` takes no wildcard: an entry
>   like `https://*.vendor.com` is dropped with only a log warning, and the
>   browser then blocks the script.
> - A core edit passing tool outcomes to graders is now core's, so drop it.
> - A login-page line pointing at your own waitlist can go if you move to
>   `waitlistConfig` and run `SIGNUP_MODE=invite_only`. Core's notice shows only
>   then, so on any other mode, keep yours.
>
> Edits you keep to Sunrise's files now have one convention, a divergence
> ledger: see `CUSTOMIZATION.md`.
>
> **Your `validate` will flag:** after this merge `check:save-errors` scans your
> components too. A hand-drawn save-error box fails until it moves onto
> `<SaveError>`, and every `<form>` fails until it has `noValidate`. Before
> adding `noValidate`, check the form's schema holds every limit its inputs
> declare. The opt-out comments are under Added, and the recipes are in
> `.context/ui/form-errors.md`. It also fails if you deleted or rewrote a core
> component named in `BOX_EXEMPTIONS`, because that entry no longer matches a
> box. Remove the entry, and add a divergence-ledger row.
>
> **Your type-check will flag:** a hand-built `UserCreatedContext` (add
> `invitation: null`), and code reading `DataErasureReceipt.subjectUserId`,
> which is now `string | null`.
>
> **Your tests will flag:**
>
> - **`tests/unit/lib/app/defaults.test.ts`**, for a seam you fill. Pin your
>   value; don't delete the row.
> - **The tenancy coverage guard**, for a registration that names a core model
>   or a fork `system` model carrying `orgId`.
> - **A test asserting `StaleSaveNotice`'s amber classes**: it is now red.
>
> **Changes a build will not catch:**
>
> - **Email-change links minted before you deploy stop working.** better-auth
>   1.7.16 rejects a change token with no `userId`. An approval link, the first
>   step, lands on the home page with no message, so the user may wait for a
>   second email that never comes. A new-address link reads as expired, and
>   the resend form on that page can't restart a change. Anyone part-way
>   through starts again from their profile.
> - **The new-address click no longer signs anyone in.** A click from a browser
>   with no session revokes every session on the account, the one that started
>   the change included, and the user signs in again at the new address. A
>   same-browser click keeps its session. The page now says "Email address
>   changed", through a new `emailChanged=1` on the link.
> - **An unverified account gets no session revocation on an email change**,
>   and its new address stays unverified: better-auth 1.7.16 no longer calls
>   `afterEmailVerification` for it. This is a known limitation, and it matters
>   most under `REQUIRE_EMAIL_VERIFICATION=false`. See
>   `.context/auth/security.md`.
> - **The image and PDF input switches on Settings** never saved, so one you
>   turned off is still on. Turn it off again.
> - **A resumed workflow step re-runs.** A crash-resume now re-runs the steps
>   that were in flight and no longer skips them, and it continues their retry
>   count. A step with side effects can repeat them on a resume, so key
>   per-attempt state on `stepAttemptId`.
> - **`db:tenancy:role`** now errors on an unknown argument. On Neon, pass
>   `--plaintext-password`.
> - **better-auth's admin plugin**, if you use it with custom access control:
>   add `set-phone`, which `/admin/update-user` now needs to change a phone
>   number.
>
> **Dependencies.** Early November's minor and patch bumps, including
> better-auth 1.7.18 and Next.js 16.4.5 (see Security). Held back in
> `.github/dependabot.yml`, as in 0.16.0: undici 8, `@anthropic-ai/sdk` 1.x,
> OpenTelemetry 3.x, and `@opentelemetry/api` 1.10.
>
> **Dependency alerts accepted for this release:**
>
> - `zod` < 4.6.6 (high, memory exhaustion on oversized input), under
>   `@vercel/blob` → `@vercel/oidc` → `@vercel/cli-config`, which pins zod
>   4.1.11 exactly. The first clean release is `@vercel/oidc` 4.0.6, and
>   `@vercel/blob` 2.8.2, the latest, accepts only 3.x. That copy only validates the Vercel CLI's own
>   config files on disk, not untrusted input. Sunrise's own zod is 4.6.7.
> - `postcss-selector-parser` (moderate), under `@tailwindcss/typography`, which
>   pins 6.0.10 exactly, as in 0.16.0. It parses only the app's own CSS, at
>   build time.
> - `glob` (moderate) and `minimatch` (moderate), under `react-email`, whose
>   latest needs glob 13. They run in the `email` command-line tool on the
>   app's own template files, not at runtime. `minimatch` is also under
>   `typescript-eslint`, dev-only.
> - `deepmerge` (low, prototype poisoning), under `@react-email/components` →
>   `@react-email/render` 2.0.6 → `html-to-text` 9. `deepmerge` has no fixed
>   version, and `@react-email/components` 1.0.12, the latest, pins that render
>   exactly; render 2.2.0 no longer uses it. It merges the renderer's own
>   options, not user input.

### Added

- **Eval graders see how each tool call went (#1044)**: `GraderInput.toolCalls`
  items (new exported type `GraderToolCall`, from
  `lib/orchestration/evaluations/graders/types.ts`) gain optional `success`,
  `errorCode` and `resultPreview`, filled from the subject's trace for agent
  subjects. `resultPreview` is the capability's redacted provenance preview.
  The stored `subjectMetadata.toolCalls` is unchanged (`{ slug, args }`), and
  the built-in graders score as before. **Fork sync:** a fork carrying this
  as a core edit (Know Your Synth) takes core's version and drops its own.
- **Eval case hooks for agents that act through their tools (#879)**: a
  new init in the fork seam `lib/app/evaluations.ts`,
  `initAppEvalCaseHooks()` (ships empty), registers per-agent hooks through
  `registerEvalCaseHooks(agentSlug, { setup, observe })` in
  `lib/orchestration/evaluations/case-hooks.ts`. `setup` runs before every
  case and returns the turn's `contextType`, `contextId`, `entityContext` and
  `scope` (`runAgentCase` gains `context`), within the chat API's limits;
  `contextType` and `contextId` come together, and `contextType`
  `'evaluation'` (exported as `EVALUATION_CONTEXT_TYPE`) is refused.
  `observe` runs after the turn. `GraderInput` gains `caseMetadata` (any
  subject whose case has metadata) and `observed`. A throwing hook fails only
  its case, as `case_setup_failed` or `case_observe_failed`. If the init itself
  throws, every agent case is refused rather than scored without its setup.
  `registeredEvalCaseHookAgents()` lists the hooked agents. An agent with no
  hooks runs as before.
- **A fork's own read rule in the owner layer (#1145)**: `OwnerPath`
  (`lib/db/owner-classification.ts`) gains a third shape, `{ reader }`: a pure
  function from the `OwnerReader` to a Prisma `where`, registered through
  `registerAppOwnerClassification()` on fork models only, with no `ownerless`
  or `alsoVisible` beside it. On an enforced ruled model, and on a `through`
  child of one, the layer narrows a narrowed caller's reads by the rule rather
  than refusing them. Lists, counts, aggregates, group-bys and to-many
  relations get it ANDed into their `where`. A read by key, an `update`,
  `delete` or `upsert` of a row outside the rule is refused;
  `updateManyAndReturn` is narrowed. A to-one reaching the
  model is refused. A rule that throws, or answers a `where` that matches every
  row (`{}`, `{ x: undefined }`, `{ AND: [] }`), refuses with the
  new `OwnerRefusalReason` `'read-rule-failed'`. Narrowing is silent: a read
  meant to see every row must run inside `runAcrossOwners(reason, fn)`.
  `readablePredicate()` takes an optional `operation`, and `narrowsByRule()`
  is exported. **Fork sync:** a space- or team-scoped model classified
  `not-personal` for want of an owner can now be `personal` with a rule.
- **A fork classifies its own models for tenancy (#964), and a user-owned
  class (#1041)**: new seam `lib/app/tenancy-classification.ts` →
  `initAppTenancyClassification()` (ships empty), registering through
  `registerAppTenancyClassification({ tier, system, globalConfig, userOwned })`
  in `lib/tenancy/classification.ts`, so a fork no longer edits
  `SYSTEM_MODELS` / `GLOBAL_CONFIG_MODELS`. A fourth class, **user-owned**
  (`USER_OWNED_MODELS`, empty in core), holds rows a person owns outside any
  org: no `orgId`, a link to a user, and not under the shared-settings rule.
  `classifyModels()` returns `userOwned` and `systemWithOrgId`; new readers
  `allSystemModels()`, `allGlobalConfigModels()`, `allUserOwnedModels()`. The
  coverage guard fails on a fork registration that names a core model, an
  `'app'` registration of a framework tier's model, or a fork `system` model
  carrying `orgId` (which would leave row isolation; the client also warns). **Fork sync:** move
  any models you added to core's lists into the new seam, then take core's
  lists as they are.
- **Letting named sites frame a page (#887)**: two new fork-owned seams.
  `lib/app/frame-ancestors.ts` → `resolveAppFrameAncestors(request)` (ships
  answering `[]`) names, per request, the exact `https://` origins allowed to
  frame that page; `proxy.ts` awaits it for paths under a listed prefix (and
  only those) and passes the answer to
  `setSecurityHeaders()`'s new third argument, `{ frameAncestors }` (type
  `SecurityHeaderOptions`, exported from `@/lib/security`). A non-empty answer
  replaces `frame-ancestors 'none'` and drops `X-Frame-Options` for that
  response; a throw, a malformed answer or an invalid origin frames nothing. `lib/app/frameable-paths.json`
  (ships `[]`) lists the framable path prefixes, which `next.config.js` also
  leaves out of its static `X-Frame-Options: DENY`. With both empty every response the app sends carries
  exactly the headers it did before. `nginx.conf` no longer adds its own
  `X-Frame-Options: SAMEORIGIN`, which contradicted the app's `DENY`; a fork
  that copied that line into its own proxy config should drop it too.
- **Third-party scripts, services and audio in the CSP (#841)**: `lib/app/csp.ts`
  gains `appScriptSrc`, `appConnectSrc` and `appMediaSrc` beside `appFrameSrc`,
  all shipping empty. Each is held to the same exact-`https://`-origin check as
  `appFrameSrc` (invalid entries dropped with a warning), except that
  `appScriptSrc` takes no wildcard, and folded into
  `getCSPConfig()` and the header for dev and prod. A fork that has filled
  `appFrameSrc` takes the new exports without a merge conflict; keep
  `appFrameSrc` last in the file.
- **Waitlist (§125)**: a new seam,
  `lib/app/waitlist-config.ts` → `waitlistConfig` (type `WaitlistConfig` in
  `lib/waitlist/config.ts`), ships `null`: no waitlist, and the new routes
  answer 404. Filled in, it declares the form's extra fields, named lists, the
  consent text's version, a `screen()` check and the retention windows
  (`retention: { removedDays, closedListMonths }`, defaults 90 days and 12
  months), and turns on
  `GET`/`POST /api/v1/waitlist`, the `<Waitlist />` and `<WaitlistForm>`
  components (`components/waitlist/`), and the Art. 15 / 17 and org-export
  wiring. Two new tenant-owned models, `WaitlistEntry` and `WaitlistListState`
  (one migration, with their `org_isolation` policies). **On an
  install whose tenancy switch is already on, the migration also enables and
  forces RLS on the two new tables**, so there is nothing to re-run after
  `migrate deploy`. A new
  per-flow sub-cap `waitlistLimiter` (`RATE_LIMIT_WAITLIST`, 5/hour per IP) and a
  `TenantContextSource` value, `'public-form'`. A fork filling the seam fails
  its row in `tests/unit/lib/app/defaults.test.ts`, as expected: pin your
  value. **Admin (t-976):** an org-tier `/admin/waitlist` page (hidden while
  the config is empty) over `GET /api/v1/admin/waitlist` (list),
  `/counts`, `/export` (CSV), `PATCH`/`DELETE /api/v1/admin/waitlist/:id`
  (remove or restore; erase) and `PATCH /api/v1/admin/waitlist/lists/:key`
  (open or close); a per-org maintenance job, `waitlistRetention`, appended to
  the tick's `backgroundTasks`; and `eraseWaitlistEntry()` now also deletes
  the org's pending invitation for the address. Guide:
  `.context/waitlist/overview.md`.

- **Waitlist confirmation and leaving (§125 t-977)**: a join now emails the
  joiner, after the response — a confirmation link to a new or unconfirmed
  entry, an "already on the list" note to a confirmed one — at most once an
  hour per entry, and the note at most once in 30 days. New public routes `POST /api/v1/waitlist/confirm` and
  `POST /api/v1/waitlist/leave`, and the pages their links open
  (`/waitlist/confirm`, `/waitlist/leave`). Two new email kinds in
  `EmailPropsMap`, `waitlistConfirm` and `waitlistAlreadyOnList`, overridable
  in `lib/app/emails.ts`. `WaitlistConfig.retention.unconfirmedDays` (default
  30, at least 7, the link's lifetime): an unconfirmed entry is deleted by the
  `waitlistRetention` maintenance task that many days after its window
  started: its join, its latest confirmation link, or an admin restore (an
  entry from before this change starts at the migration). At most three
  confirmation links per entry (`WAITLIST_CONFIRM_MAX_LINKS`), and none to an
  entry `screen()` flagged. Every link sent stays good until it
  expires or the address is confirmed; a re-send adds one rather than
  replacing it. A new tenant-owned model, `WaitlistConfirmToken`, holds the
  links' hashes and cascades with its entry, so whatever deletes an entry
  deletes its links. New columns `WaitlistEntry.lastEmailedAt`,
  `confirmWindowFrom` and `confirmLinksSent`, and a `TenantContextSource` value,
  `'waitlist-link'`. Leave works with no waitlist config, so dropping the
  config never strands the links in people's inboxes, and `waitlistRetention`
  still prunes the rows a dropped config left, on the default windows.

- **Waitlist invites, and linking the new account (§125 t-978)**: two new
  org-tier admin routes. `POST /api/v1/admin/waitlist/:id/invite` invites one
  entry (re-sends when its own invitation is pending; `inviteLimiter`).
  `POST /api/v1/admin/waitlist/invite` invites a wave — the ticked ids, the
  next N by join date, or N at random, narrowed to a list and/or one answer —
  at most `WAITLIST_INVITE_WAVE_MAX` (50), reporting every row, under a new
  per-flow sub-cap `waitlistInviteWaveLimiter` (`RATE_LIMIT_WAITLIST_INVITE_WAVE`,
  5/hour per admin). Both invite as `USER` into the entry's org through
  `deliverInvitation()`, and refuse removed, joined, unconfirmed and flagged
  entries, an address with an account, and another invitation pending for the
  address. Removing an entry (`PATCH /api/v1/admin/waitlist/:id`,
  `{ removed: true }`) now also revokes every invitation it was sent; other
  invitations for the address are left. `InvitationMetadata` gains an
  optional `waitlistEntryId`, and
  `RedeemedInvitation` (the user-created seam's `ctx.invitation`) an optional
  `waitlistEntryId`: a sign-up that redeems a waitlist invitation, by password
  or OAuth, sets the entry's `userId` and `joinedAt` before the fork's hooks
  run. `WaitlistConfig.joinPath` (optional, a path on this site, default `/`):
  under `SIGNUP_MODE=invite_only` with a waitlist config, the login page
  points there ("Join the waitlist") where it would otherwise say nothing — a
  fork carrying its own line in `app/(auth)/login/page.tsx` can drop it.

- **Private files and downloads on Vercel Blob** (#1012, #1155): the Vercel
  Blob provider can now read objects back (`download()`, through the SDK's
  `get()`) and hold private files. A new optional env var,
  `BLOB_PRIVATE_READ_WRITE_TOKEN`, names a second store created with Private
  access, and `upload({ public: false })` writes there instead of throwing. A
  private upload returns the signed read route's address, and `getSignedUrl()`
  mints its token as the local provider does, so `privateObjects` and
  `signedUrls` are on whenever the private store is configured, and
  `upload_to_storage` works at `TENANCY_MODE=multi` on Vercel. `delete()` and
  `deletePrefix()` now sweep both stores, except that a Vercel Blob URL goes
  only to the store its hostname names. `BLOB_READ_WRITE_TOKEN` is unchanged
  and still the public store. Either token alone makes a provider, and an
  upload whose store is missing throws: with only the private token, avatar
  uploads are refused. `VercelBlobProviderConfig.token` is now optional,
  alongside the new `privateToken`, and `vercelBlobConfigSchema` accepts either
  or both. Guide: `.context/storage/overview.md`.

- **`CapabilityContext.stepId`, `stepAttempt` and `stepAttemptId`**: the
  workflow step a capability was dispatched from, which retry of it this is
  (0 first), and an opaque id for this attempt. Set by the `tool_call` and
  `agent_call` executors. Key per-attempt state on `stepAttemptId`: the
  engine mints a new one every time it runs a step's executor (each retry,
  loop visit, operator retry-step, parallel branch and `orchestrator`
  delegation), so no two attempts share it. A crash-resume continues the
  attempt it was interrupted in — same number, same id, and its retry count,
  so a resumed step no longer gets a fresh set of retries — from the new
  `AiWorkflowRunningStep.attempt` and `attemptId` columns (one migration)
  (#1143, t-965).
- **`<SaveError>`** (`components/forms/form-error.tsx`) and **`readSaveError()`
  / `applyFieldErrors()`** (`lib/errors/save-error.ts`): the one way a form
  shows a save the server refused. The form places it beside the Save button
  that was pressed; it is red, announced, and brought into view and focused on
  every new failure, or focus goes to the first field the server named. The
  helper reads both server field-error shapes (`validateRequestBody`'s
  `{ errors: [{ path, message }] }` and `handleAPIError`'s
  `Record<path, string[]>`) through a typed server-path → field table. A
  tabbed form passes `onRevealField(fields)` to bring forward the tab holding
  a rejected field. The settings page, the event subscription form, the
  admin forms with a Save button, the admin lists and confirm dialogs (one
  box above each list; a dialog keeps its failure inside and stays open), and
  the sign-in and account forms use it. See `.context/ui/form-errors.md`
  (§124).
- **`useSaveFailure()`** (`lib/hooks/use-save-failure.ts`): owns a page's
  failed save. It reads the error, puts field messages on a react-hook-form
  form, and wraps submit so every press clears the last failure;
  `NO_SERVER_FIELDS` is its table for a page that places no field messages,
  and `report(err, context)` leads the message with what it was about (a list
  row reported above its table). `invalid` is react-hook-form's `onInvalid`
  (`handleSubmit(onSubmit, save.invalid)`), so a save the schema blocks says
  how many fields need fixing by Save and focuses the first; `block(problems)`
  does the same for a plain-state form's own checks. `submit` also blocks a
  press while a number field holds something the browser can't read (`1,000`),
  which would otherwise save as blank. **`invalidSave()`** and
  **`unreadableNumbers()`** (`lib/errors/save-error.ts`) are the same for a
  form that holds its failure itself (t-964).
  Also **`isStaleSave()`** (`lib/errors/save-error.ts`), for a page that only
  needs to know a save was refused as stale (§124).
- **`apiErrorFromResponse()`** (`lib/api/client.ts`): the `APIClientError`
  `apiClient` would have thrown for a failed response, for a caller that sends
  its own `fetch` (a multipart upload, a stream), so its save error reads the
  same way (§124).
- **`useCommittedDialog()`** (`lib/hooks/use-committed-dialog.ts`): locks a
  dialog while its save runs. The action and Cancel are disabled and Escape
  or an outside click is ignored, so a second click can't send twice and a
  refusal is never lost; the dialog's failure clears as it opens and closes.
  Every admin dialog that saves uses it; dialogs that run or test something
  (re-run an execution, audit models) are out of §124's scope (§124).
- **`npm run check:save-errors`** (`scripts/ci/check-save-error-boxes.ts`):
  reports a component that draws its own red box for a failed save instead of
  using `<SaveError>`. It runs in `npm run validate` and as its own CI step,
  over every `.tsx` under `components/` and `app/`. **Forks:** your own
  components are scanned too, so a form of yours with a hand-drawn save error
  fails `validate` after this merge. Move it onto `<SaveError>` (the recipes
  are in `.context/ui/form-errors.md`), or, for a box that isn't a save (a
  run, a test, an export), put `{/* save-error-box-ignore: <why> */}` on the
  line above it (`// save-error-box-ignore: <why>` inside parentheses, where
  JSX braces don't parse). Don't add your paths to `BOX_EXEMPTIONS`: that list is
  Sunrise's own (§124).
  It also fails a `<form>` without `noValidate`: with a limit on any input
  (`required`, `max`, `type="email"`), the browser blocks Save with its own
  bubble before the form's validation runs, so the shared error never shows.
  **Forks:** each `<form>` of yours fails `validate` until it has
  `noValidate`. Before adding it, check the form's schema holds every limit
  its inputs declare (a `type="number"` with no `step` means whole numbers:
  `.int()`), or the check moves to the server; then pass `save.invalid` to
  `handleSubmit`. A form that must keep the browser's checks takes
  `{/* browser-validation-ignore: <why> */}` on the line above it (t-964).

### Changed

- **`DataErasureReceipt` has a subject kind, and `subjectUserId` is nullable
  (§125 t-975).** New column `subjectKind` (`'account'` | `'waitlist'`,
  default `'account'`); every existing receipt reads as an account receipt
  and keeps its id. A `'waitlist'` receipt records a person erased from the
  waitlist with no account, and names no user (`subjectUserId` null); the
  CHECK `data_erasure_receipt_subject_kind` holds the pairing (drift probe
  A13). Code that reads `subjectUserId` off a receipt now gets
  `string | null`; a query by `subjectUserId` is unchanged. The writer is
  `eraseWaitlistEntry()` (`lib/waitlist/erase.ts`). The erased-subject
  readers (`matchErasedSubjects()`, `findErasedSubjects()`,
  `anyoneErasedSince()` and the run-recipients scans) read account receipts
  only, so a waitlist receipt makes no recipient writer refuse anything,
  also for a confirmed entry. A subject access export now also lists the
  account's waitlist receipts (the linked entry's, and those under its
  verified address), and leaves `actorUserId` out of every receipt it
  lists. Guide: `.context/privacy/data-erasure.md`, "Waitlist-only receipts".

- **The user-created seam says which invitation a signup redeemed.**
  `UserCreatedContext` gains `invitation: { invitedAt, invitedBy, orgId } |
  null` (`RedeemedInvitation`, `lib/auth/user-created-hooks.ts`), on both the
  password and the Google path, where the token is consumed before the account
  exists. `orgId` is the install org when the invitation named none.
  **Breaking for code that builds a `UserCreatedContext` by hand** (a fork's
  tests, say): add `invitation: null` (#1136, t-973).
- **`StaleSaveNotice` is now red and moves into view** — it is the stale
  variant of `<SaveError>`, with the same props, Reload and Copy my changes.
  `StaleSaveNoticeProps` is now an alias of `StaleSaveProps` from
  `components/forms/form-error.tsx`. **Forks:** a page rendering it gets the
  new look and focus behaviour with no change; a test asserting its amber
  classes needs updating (§124).

- **The new-address click of an email change no longer signs anyone in.** With
  better-auth 1.7.16 it mints no session, so a click from a browser with no
  session now revokes every session on the account, and the user signs in again
  at the new address. A same-browser click keeps the session it carries. The
  verification link marks a change with `emailChanged=1`, and
  `/verify-email/callback` then says the address changed rather than "Email
  Verified!" (t-994).

### Fixed

- **A second avatar upload failed on Vercel Blob.** The SDK refuses to
  overwrite an existing blob unless asked, and avatars use one fixed key per
  user, so every re-upload threw. The provider now
  overwrites, as S3 and local always have.

- **`db:tenancy:role --create` failed on Neon.** Neon's control plane accepts
  only the password itself, not the SCRAM-SHA-256 verifier the script sends,
  so the role was never created. A new `--plaintext-password` flag sends the
  password as written, on create and on reset; without it the verifier is
  sent, as before. **On Neon, pass the flag.** It is refused over an
  unencrypted connection, and the server can then keep the statement,
  password included (its log, `pg_stat_statements`), which the script warns
  of. An unknown argument is now an error rather than ignored (#1131, t-972).
- **At `TENANCY_MODE=multi`, a platform admin could not mint, list or revoke an
  admin API key.** An `admin` key binds no org (`orgId` NULL), and the
  `ai_api_key` isolation policy refuses such a row from inside every org, so
  minting one answered `500` and list and revoke could not see it. The
  self-service routes now handle a platform key outside the org, under
  `runAsSystem`, narrowed to the caller's own row
  (`lib/auth/user-api-keys.ts`); the policy is unchanged, so an org's reads
  still see no platform key. From a browser session in the default
  organisation, where platform keys are minted, the list includes the
  caller's platform keys beside the org's and revoke reaches them; from a
  customer org, or from any API key, it does neither. Revoke
  is now one conditional write, so concurrent revokes cannot move the recorded
  time (#1132, t-971).
- **An idle maintenance tick still queried the database when its cron used an
  API key, so a scale-to-zero database never suspended.** Before the idle gate
  could answer, the proxy's rate limiter looked up the `sk_` key and
  `resolveApiKey` read it and wrote `lastUsedAt`. The tick's `GET` now also
  accepts `Authorization: Bearer $CRON_SECRET`, the variable Vercel Cron sends,
  checked in constant time with no database call; admin API keys still work.
  **Action for operators:** set `CRON_SECRET` to a random value of at least 32
  characters (`openssl rand -base64 32`), not an `sk_` key, and revoke the old
  cron key. An `sk_` value is never matched as the secret: it still works
  through the admin-key check, so revoking it still stops it, but it queries.
  The value is read from `process.env`, not the core env schema, so a fork that
  declares `CRON_SECRET` in `lib/app/env.ts` still boots; **a fork that already
  sets `CRON_SECRET` for its own cron routes now also lets that value run this
  tick**. The secret is checked before `withAdminAuth`, so `canAdminister` is
  not asked about it. That is by design: the tick is system work, and a policy
  in safe mode must not stop it. A fork that wants its policy to decide sets
  `CRON_SECRET` to an admin `sk_` key, which the secret check never matches, so
  the guard decides; that costs the idle tick its queries again (#1130, t-969,
  t-970).
- **A workflow run resumed after a crash skipped the step it crashed in.**
  The engine records a run's current step when the step starts and never
  moved it on, so the orphan sweep resumed after the step that was in flight:
  that step, and everything waiting on it, never ran, and a run whose last
  step was in flight was marked completed without it. The engine now saves
  where its walk is on `AiWorkflowExecution.walkState` (new nullable column,
  migration included) and a crash-resume continues from there: it re-runs the
  steps that were in flight and keeps a route's chosen branch, a parallel
  branch's successors, a loop's downstream steps and a bounded retry's count
  and reason. Approval and retry-step resumes are unchanged. Saved multi-turn
  state is now replayed only into the step that recorded it; a resume used to
  hand it to the next step to run (t-966).
- **Changing your password with the wrong current password said it
  succeeded.** better-auth's client answers a refusal as `{ error }` rather
  than throwing it, and the password form only read a throw, so it showed
  "Password changed successfully" while nothing changed. It now shows "Current
  password is incorrect" under that field (§124).
- **The org-wide image and PDF input switches on Settings never saved.**
  `PATCH /api/v1/admin/orchestration/settings` accepted
  `imageInputGloballyEnabled` and `documentInputGloballyEnabled`, answered
  200, and dropped both, so turning either off said "Saved" while chat kept
  accepting uploads. It now writes them. **Forks:** a switch you turned off
  was never stored, so Settings shows it on and uploads are still allowed. If
  you meant it off, turn it off again and save after this merge (t-963).

### Security

- **The user-created seam reported a public signup for an invited address as
  invited.** On the email/password path `viaInvitation` was true whenever an
  invitation was pending for the address, without a token being presented, so
  under `SIGNUP_MODE=open` anyone who signed up first with an invited address
  was reported as invited, and a fork hook acting on it (granting the
  invitation's roles, say) acted for them. `viaInvitation` and the new
  `invitation` now come only from signals that prove a token: the acceptance
  the before hook records, and `accept-invite`'s own context. Such a signup
  is now verified like any other: it gets its verification email, and its
  welcome email waits for verification. `accept-invite` also reads the
  invitation whose token it validated, not an expired one for the same
  address.
  **Forks:** a hook that granted anything on `viaInvitation` should be
  re-checked against accounts created that way before this release (#1136,
  t-973).
- **better-auth 1.7.18 and Next.js 16.4.5.** better-auth 1.7.16 fixes, among
  others, email verification links working for another account and a string
  `email_verified: "false"` being read as verified. Its fix for revoked sessions
  staying usable covers secondary storage and named flows; Sunrise revokes rows
  directly, so its up-to-5-minute cookie-cache window remains. Next.js 16.4.5 carries
  seven moderate advisories, including cross-user `use cache` disclosure, an
  SVG optimizer bypass and `HttpOnly` cookie exposure on Edge routes (t-994).

## [0.16.0] — 2026-10-27

> **Alpha release.** Twenty-second tagged Sunrise release. **MINOR bump**. It
> lets agents use the providers' own tools: web search on Claude and on
> OpenAI (through a new opt-in Responses API path), and code execution on
> both. It adds the newer model parameters (stop sequences, top P, verbosity,
> parallel tool calls, service tier, `xhigh` and `max` reasoning effort),
> prompt caching on Claude with cache-priced cost rows, the model's reasoning
> summary in the admin chat and trace, and Claude thinking blocks kept across
> a tool loop. And it finishes erasure's stale-write protection (§122):
> versioned saves that require `If-Match`, backups this install sealed,
> actions on a run under its row lock, and deliveries checked for erasures
> since their copy was taken. Measured against `v0.15.0`: 36 PRs merged, no
> direct commits, 16 issues closed (15 fixed, 1 declined); the suite is 1,400
> files and 30,364 tests.
>
> ## What a fork has to do
>
> **Three migrations, then `npm run db:seed`.** All three only add nullable
> columns (one with a constant default), so none rewrites or scans a table:
> `20261026120000_cost_log_cache_tokens` (`ai_cost_log`),
> `20261026130000_agent_model_params` and
> `20261027100000_agent_provider_tools` (`ai_agent`). The seed re-runs the
> platform-agents unit, whose reconcile now shares one provider catalogue
> across orgs; its result is unchanged.
>
> **API clients must read before they write.** These routes now require the
> record's version back as `If-Match`, and answer `428
> PRECONDITION_REQUIRED` without it and `412 STALE_RECORD` once the record
> moved on, an erasure included, with nothing written:
>
> - `PATCH /workflows/:id` with `draftDefinition`, `POST
>   /workflows/:id/publish` and `POST /workflows/:id/discard-draft`
>   (`definitionVersion` from `GET /workflows/:id`). `POST /workflows` with
>   `copiedFrom` is refused with 412 when its source moved on.
> - `PATCH /settings` with `escalationConfig` (`escalationVersion`), `PATCH
>   /webhooks/:id` and `PATCH /workflows/:id/schedules/:scheduleId`
>   (`version`).
>
> **Your type-check will flag:** a hand-built `ErasureExternalContext` or
> `ErasureTxContext` (new required `email` and `emailVerified`), and the
> removed `refuseErasedSubjects` (see Removed).
>
> **Your tests will flag:**
>
> - **`stale-writers.test.ts`, new in this release**, fails for any fork file
>   that writes a column erasure scrubs in place (`SCRUBBED_COLUMNS`, on
>   `AiWorkflowExecution`, `AiWorkflowRunningStep`, `AiWorkflowStepDispatch`,
>   `AiWorkflowExecutionLeaseEvent`, `AiWebhookDelivery`,
>   `AiEventHookDelivery`, `AiWorkflow`, `AiWorkflowVersion`,
>   `AiOrchestrationSettings`, `AiWebhookSubscription` and
>   `AiWorkflowSchedule`), until it declares how it knows its copy is stale
>   with `registerStaleWriter()`.
> - **The owner-classification test** now counts a `String` column named
>   `…UserId` as a user link, so an unclassified one fails until it is
>   classified in `lib/app/owner-classification.ts`.
> - **A test asserting Anthropic's joined `system` string**: it is now sent as
>   one text block per system message.
>
> **Changes a build will not catch:**
>
> - **Claude's `inputTokens` now counts cached input**, as OpenAI's already
>   did. A fork that prices `inputTokens` itself should pass the usage to
>   `calculateCost`, or it prices cache hits at the full rate.
> - **Backups are now sealed.** A backup this install sealed keeps contacts
>   re-added after an erasure when restored into the same org. Every bundle
>   exported before 0.16.0 is unsealed, so restoring one strips anyone ever
>   erased, as before. Rotating `BETTER_AUTH_SECRET` unseals the bundles
>   sealed before it.
> - **The app export collector is also passed `emailVerified`.** A
>   collector that spreads its argument into a Prisma query passes the extra
>   field, which Prisma refuses on a model without that column.
> - **Erasure checks count only erasures since a copy was taken.** A
>   `send_notification` step emails an address re-entered after an older
>   erasure again; deliveries naming someone hold a database connection while
>   they wait for an erasure's locks (up to 30 s).
> - **Provider tools are off until an agent turns them on**, and then they
>   cost: $0.01 a web search, and code execution's container time, estimated
>   as the measured run time with a 5-minute minimum per container. Files the
>   code makes are not delivered; Anthropic's copies are deleted. Turning on
>   Anthropic web search needs an organisation admin to enable it in the
>   Console.
> - **Replayed provider blocks.** The new `LlmReasoningBlock` rides on
>   `LlmResponse.reasoning` and the `done` chunk: Claude's thinking, and both
>   providers' web search and code runs. A fork with its own tool loop must
>   copy `reasoning` onto the assistant message it appends, or Claude rejects
>   a thinking turn and the searches and code runs are lost. A fork that
>   checks `agent_call` turns against its own schema must accept the blocks,
>   or a resumed step starts again.
> - **An agent's fallbacks never include its own primary**, and a platform
>   agent's `defaultBinding` is now called with a shared `catalogue` (a
>   one-argument one still works).
> - **The Anthropic SDK (0.137) traces itself with OpenTelemetry** when a
>   global `TracerProvider` is registered, sending `traceparent` and
>   metadata-only spans. Sunrise registers none; a fork that does can opt out
>   with `ANTHROPIC_OPEN_TELEMETRY=false`.
>
> **Dependencies.** Late October's bumps, including two majors:
> `@hookform/resolvers` 6, whose only break is the effect-ts resolver (Sunrise
> uses `/zod`), and happy-dom 21, test-only, which makes CSS and iframe loading
> opt-in, so a fork's component tests that rely on either must switch it on.
> Also `@anthropic-ai/sdk` 0.137, better-auth 1.7.13, dompurify 3.4.17 and
> fast-uri 3.1.9 (see Security). Held back in `.github/dependabot.yml`: undici
> 8, `@anthropic-ai/sdk` 1.x, OpenTelemetry 3.x, and `@opentelemetry/api`
> 1.10, which every OpenTelemetry 2.x package caps its peer below.
>
> **Dependency alerts accepted for this release:**
>
> - `zod` < 4.6.6 (high, memory exhaustion on oversized input), under
>   `@vercel/blob` → `@vercel/oidc` → `@vercel/cli-config`, which pins zod
>   4.1.11 exactly; no release of it takes a patched zod yet. That copy only
>   validates the Vercel CLI's own config files on disk, not untrusted input.
>   Sunrise's own zod is 4.6.7.
> - `postcss-selector-parser` (moderate), under `@tailwindcss/typography`, as
>   in 0.15.0: the fix is in a major the plugin doesn't accept yet, and it
>   parses only the app's own CSS, at build time.

### Added

- **The providers' own code execution on agents (t-956).** `ProviderTools`
  gains `codeExecution` (`{}`, stored in `AiAgent.providerTools` beside
  `webSearch`), with a switch on the agent form. On Claude Opus, Sonnet and
  Haiku 4.5 and later (new `acceptsCodeExecution()`) Anthropic's
  `code_execution_20260521` tool is sent; on OpenAI itself the request takes
  the Responses API path with `code_interpreter` in a no-network container
  (new `acceptsOpenAiCodeInterpreter()`, `takenProviderTools()`,
  `codeInterpreterRefusal()`). `LlmReasoningBlock` gains
  `code_execution_tool_result` and `openai_code_interpreter_call`, and
  `server_tool_use` now also names `bash_code_execution` /
  `text_editor_code_execution`. A tool loop replays them, so the next call
  reuses the container, and the `agent_call` checkpoint keeps them. What the
  code prints reaches the model and the trace (`provider:code_execution`);
  files it makes are not delivered, and Anthropic's copies are deleted from
  its Files storage straight after the call that made them. New `LlmUsage.codeExecution`
  (`{ runs, billedSeconds, usdPerHour }`) is priced by `calculateCost` and
  stamped on the cost row: each container a reply uses is billed the larger
  of its measured run time and 5 minutes (`lib/orchestration/llm/code-execution.ts`),
  an estimate since neither provider reports the time. On OpenAI, with code execution on, the search limit isn't sent as `max_tool_calls`, which would cap code runs too. New exports on
  `@/lib/orchestration/llm`: `CodeExecutionOptions`, `CodeExecutionUsage`,
  `CODE_EXECUTION_MIN_BILLED_SECONDS`, `CODE_EXECUTION_USD_PER_HOUR`,
  `AnthropicCodeExecutionContent` and `AnthropicServerToolName`. New
  `withProviderTool()` sets one provider tool and keeps the others: turning
  web search off on the form no longer clears the whole value. **Forks:** a
  consumer that switches on `LlmReasoningBlock.type`, or reads
  `server_tool_use` as a web search, meets the new variants and names; a fork
  that checks `agent_call` turns against its own schema must accept them; a
  fork that logs cost itself should pass `codeExecution` to `logCost` beside
  `webSearchRequests`.

- **OpenAI's web search on agents, through the Responses API (t-955).** An
  agent with `providerTools.webSearch` on OpenAI itself (`api.openai.com`)
  now searches. The request goes through the Responses API
  (`lib/orchestration/llm/openai-responses.ts`) when the model offers web
  search (new `acceptsOpenAiWebSearch()`, plus `acceptsOpenAiWebSearchFilters()`
  when a site list is set) and isn't structured output or at `minimal`
  effort. Every other OpenAI-compatible request stays on Chat Completions
  unchanged. The path is stateless (`store: false`). `LlmReasoningBlock`
  gains `openai_reasoning` and `openai_web_search_call` variants, which a
  tool loop replays and the `agent_call` checkpoint keeps; the Anthropic
  adapter leaves them out. Reasoning summaries stream as `reasoning` chunks,
  and an unverified OpenAI organisation's refusal is retried without them.
  On OpenAI a site with a path is sent as its host. The search limit caps
  each call, not the reply: `spendWebSearches()` now keeps the agent's whole
  limit on the new `WebSearchOptions.replyLimit`. Searches cost $0.01 each and
  show in the trace, as on Anthropic. `stopSequences` is dropped on this
  path. A replayed reasoning item OpenAI can't decrypt (`400
  invalid_encrypted_content`, as a damaged checkpoint gets) is retried once
  without the reasoning items, keeping the search and code items; it is
  meant for a fallback onto another organisation's credential too (t-959).
  **Forks:** a fork `LlmProvider` or consumer that switches on
  `LlmReasoningBlock.type` meets two more variants. A fork that checks
  `agent_call` turns against its own schema must accept them, or a resumed
  OpenAI step starts again.

- **Anthropic's web search on agents (t-912).** New `LlmOptions.providerTools`
  (`ProviderTools`, `WebSearchOptions` in `lib/orchestration/llm/types.ts`)
  sends Anthropic's `web_search` server tool, with a search limit and allowed
  or blocked domains, on Claude models that offer it (`acceptsWebSearch()`).
  `AiAgent` gains a nullable `providerTools` JSON column (migration
  `20261027100000_agent_provider_tools`), platform-owned on a platform agent,
  in the agent registry, the create / update / export / backup schemas
  (`agentProviderToolsField`, `providerToolsSchema`) and a Web search control
  on the agent form. `LlmReasoningBlock` gains `server_tool_use` and
  `web_search_tool_result` variants (results as `WebSearchResult`), returned in
  order with thinking blocks so a tool loop replays the searches. A
  `pause_turn` stop is now sent back to carry on (up to three times) instead of
  read as a finished answer. `WebSearchOptions.maxUses` caps one reply, not
  one request: the adapter sends each paused-turn continuation the searches
  left, and `spendWebSearches()` (`lib/orchestration/llm/model-params.ts`)
  does the same for a tool loop's next call; at 0 the tool comes off and a
  search left waiting gets Anthropic's `max_uses_exceeded` result.
  `AgentCallTurn` gains an optional `webSearchRequests`, so the cap holds
  across an `agent_call` resume.
  `LlmUsage.webSearchRequests` counts the searches; `calculateCost` adds
  `WEB_SEARCH_USD_PER_REQUEST` ($0.01) a search to the total and reports it as
  `webSearchCostUsd`, and `logCost` (new `LogCostParams.webSearchRequests`)
  records both in the row's metadata. Each search is a `provider:web_search`
  entry in the chat trace. **Forks:** an `AiAgent` fixture typed against
  Prisma needs `providerTools`; a fork tool loop that sends `providerTools`
  should pass each call's options through `spendWebSearches()`, or the search
  limit applies per call; a fork `LlmProvider` or consumer that switches
  on `LlmReasoningBlock.type` meets two new variants; a consumer that summed
  `inputCostUsd + outputCostUsd` for a total should read `totalCostUsd`.

- **The model's reasoning in the admin chat and trace (t-953).** `StreamChunk`
  (`lib/orchestration/llm/types.ts`) gains a `{ type: 'reasoning'; text }`
  variant, yielded as the model reasons: Claude's thinking deltas (adaptive
  models now send `thinking.display: 'summarized'`, since they default to
  `'omitted'`), and the `reasoning_content` / `reasoning` deltas some
  OpenAI-compatible providers (DeepSeek, OpenRouter, vLLM) put on Chat
  Completions. OpenAI's own summaries need the Responses API, so they come
  only on its web search path (t-955). `ChatEvent` gains `{ type: 'reasoning'; delta }`, sent only when
  the request sets `includeTrace`, so consumer and embed streams don't carry
  it. `MessageMetadata.reasoningSummary` stores the text on every assistant
  message that had some. The admin chat and the conversation trace viewer
  show it in a collapsed panel. **Forks:** a fork `LlmProvider` doesn't have
  to yield the new chunk, and a fork consumer of `chatStream` or `streamChat`
  that switches on `type` can ignore it.

- **Stop sequences, top P, verbosity, parallel tool calls and service tier
  (t-911, t-913).** New `LlmOptions` fields `stopSequences`, `topP`,
  `verbosity`, `parallelToolCalls`, `serviceTier` (types and their lists
  `VERBOSITIES`, `SERVICE_TIERS`, `MAX_STOP_SEQUENCES` in `types.ts`), each
  sent only to models that take it and dropped elsewhere. `AiAgent` gains the
  same five columns (migration `20261026130000_agent_model_params`), in the
  agent registry, the create / update / export / backup schemas
  (`modelParamFields`) and the agent form; `serviceTier` is org-owned on a
  platform agent, the rest platform-owned. An `llm_call` step takes them as
  config. `modelParamOptions()` (new `lib/orchestration/llm/model-params.ts`)
  turns stored values into options. `LlmUsage.serviceTier` reports a flex or
  priority call, which `calculateCost` prices at 0.5× / 2× and `logCost`
  stamps on the row's `metadata.serviceTier`. **Forks:** an `AiAgent` fixture
  typed against Prisma needs the five fields, and the platform-agent banner
  now lists the service tier among the org's settings.
- **Prompt caching on Claude, and cache-priced cost rows (t-909).** Every
  Anthropic request now carries a `cache_control` breakpoint on the agent's
  composed system prompt (with the tools ahead of it), and one on the last
  turn when the request has earlier turns. No
  configuration and no top-level automatic caching, which some gateways
  refuse. New `LlmUsage` (`lib/orchestration/llm/types.ts`), now the type of
  `LlmResponse.usage`, the stream's `done` chunk and `ProviderError.usage`,
  adds `cacheReadTokens` / `cacheWriteTokens`; OpenAI's
  `prompt_tokens_details.cached_tokens` is read too. `calculateCost` takes an
  optional fourth argument with those counts and prices them from the new
  `ModelInfo.cacheReadCostPerMillion` / `cacheWriteCostPerMillion` (read from
  OpenRouter), else Anthropic's 0.1× / 1.25×, else the full input rate.
  `LogCostParams` takes the same counts, and `AiCostLog` gains nullable
  `cacheReadTokens` / `cacheWriteTokens` columns (migration
  `20261026120000_cost_log_cache_tokens`). The structured-completion
  helper's `tokenUsage` gains optional `cacheRead` / `cacheWrite`.
- **`xhigh` and `max` reasoning effort (t-906).** `ReasoningEffort`
  (`lib/orchestration/llm/types.ts`) gains `'xhigh' | 'max'`, accepted on
  agents, every LLM step's `reasoningEffort`, the agent export bundle and the
  backup format, and offered as Extra high / Max in the admin select. The full
  list is the new exported `REASONING_EFFORTS` (`types.ts`).
  Adaptive-thinking Claude models get them as `output_config.effort`;
  budget-taking Claude models get a 32768 / 65536 thinking budget, clamped as
  before; OpenAI-compatible reasoning models get `high`
  (`openAiReasoningEffort()`). Older bundles import unchanged. **Forks:** a
  `switch` over `ReasoningEffort` needs the two new cases.
- **Routes can declare credential path segments (t-933, #971).** New scaffold
  `lib/app/credential-paths.ts` (`appCredentialPaths`, ships empty) lists route
  patterns such as `'/m/[joinRef]'`; the declared segments are collapsed to
  `[param]` whatever their length by `collapseDynamicSegments()`, so a short
  share or room code no longer reaches the access log, guard log lines, client
  error reports, Sentry or page-view analytics. Core declares its own in the
  exported `CREDENTIAL_PATHS` (better-auth's
  `/api/auth/reset-password/[token]`), so that token is now collapsed
  whatever its length; nothing else changes while the fork's list is empty.
  `credentialPathProblem()` says why a pattern would be skipped. The
  20-character shape rule stays as the backstop.
- **`sendEmail` takes message headers (t-935, #854).** New optional
  `headers` on `SendEmailOptions` (`lib/email/send.ts`) is passed to Resend
  unchanged, so a fork can send the one-click unsubscribe headers
  (`List-Unsubscribe`, `List-Unsubscribe-Post`) bulk senders need. Only the
  header names are logged. No change to sends that omit it.
- **A fork's org-tier admin routes (§111, t-927).** New scaffold
  `lib/app/admin-tier-routes.ts` (`APP_ORG_TIER_ADMIN_ROUTES`, ships empty)
  lists the fork's admin API routes and wrappers that declare `tier: 'org'`, so
  the roster test passes without the fork editing core's
  `ORG_TIER_ADMIN_ROUTES`. Held to core's checks; nothing reads it at runtime.
  The roster test now reads every module under `app/`, not only route files,
  so a tier-baking wrapper under `app/` is seen — **a fork with an unlisted one
  will now fail that test** until it is listed here. See
  `.context/auth/authorization.md` ("Admin tiers").
- **A fork's landing page for org admins (§111, t-928).** New scaffold
  `lib/app/admin-landing.ts` (`appOrgAdminLandingRoute`, ships `null`) names
  where `/admin` sends an org OWNER/ADMIN. Used only if it is an org-tier page;
  otherwise `/admin` logs an error and keeps `/admin/orchestration`, and the
  roster test fails.
- **A fork can keep core's orchestration platform-only (§111, t-929).**
  `closeCoreOrgTierSection('orchestration')` from `lib/auth/admin-tier.ts`,
  called in `initAppOrgTierAdminPages()`, closes the section's pages, nav items
  and admin API routes to org admins on that install. They read one narrowed
  answer: `orgTierAdminPages()` for pages and nav, `closedCoreOrgTierSections()`
  for the guard. Members and Support access stay open. With no landing named,
  `/admin` sends an org admin to Members. Behaviour-neutral when unused; rolled
  back with the rest of the init on a throw. `AdminSidebar` now takes a
  required `orgTierPages` prop. See `.context/auth/authorization.md`
  ("Admin tiers").

- **Stale-writer manifest for erasure (§122, t-887).** `lib/privacy/stale-writers.ts`
  lists every file that writes a column erasure scrubs in place, with how it
  knows its copy is stale. `tests/unit/lib/privacy/stale-writers.test.ts` parses
  the tree and fails on an unlisted writer, so **a fork file that writes one of
  those columns fails the build until it declares itself** with the new
  `registerStaleWriter()` (`lib/privacy/erasure-hooks.ts`), called from
  `initAppErasureHooks()` in `lib/app/erasure.ts`. Nothing changes at runtime.
  See `.context/privacy/data-erasure.md`.
- **Thinking blocks across a tool loop (t-897, t-908).** New type
  `LlmReasoningBlock` on `@/lib/orchestration/llm`, and an optional `reasoning`
  field on `LlmResponse`, `LlmMessage` and the `done` `StreamChunk`. The
  Anthropic provider returns a turn's `thinking` / `redacted_thinking` blocks
  there and replays an assistant message's blocks unchanged; the chat and
  `agent_call` tool loops carry them between requests. Optional, so a fork's
  `LlmProvider` that ignores the field is unaffected; a fork with its own
  tool loop over Claude should copy `reasoning` from the response onto the
  assistant message it appends. See `.context/orchestration/llm-providers.md`.
- **`runStructuredCompletion` takes a `reasoningEffort` (t-940, #981).**
  Optional, forwarded on both attempts; no core caller sets it. A thinking
  model's reasoning counts against `maxTokens`, so a caller setting it should
  raise `maxTokens` and `timeoutMs` from their plain-extraction defaults; the
  option's doc comment in `lib/orchestration/llm/structured-completion.ts` says
  why.
- **`presentSessionEntry()` for routes that enter an org outside the guards
  (t-941, #1068).** New on `lib/auth/support-principal.ts`, with
  `refuseReadOnlySupportWrite()` (the guards' own refusal, now shared) and
  `READ_ONLY_SUPPORT_MESSAGE`. After `enterSessionOrg()`, it refuses and logs a
  write under a READ_ONLY support grant with a 403 and returns the session with the
  default user role inside a support session, as the guards do. **A fork route
  that calls `enterSessionOrg()` itself should adopt it**, and run its work in
  `runAsOrg()` so the audit log stamps the grant: since 0.15.0 such a
  route sees a support actor as a platform `ADMIN`, and a READ_ONLY grant does
  not stop its writes. See `.context/tenancy/support-access.md` ("Entering an
  org outside the guards").
- **A leaf fork's own `lib/app/` modules (t-942, #847).** New scaffold
  `lib/app/own-modules.ts` (`appOwnModules`, ships empty) lists a fork's own
  modules under `lib/app/`. VERSIONING.md's seam check, CUSTOMIZATION.md §4's
  table check and the `SEAM_DEFAULTS` row check skip them, so a leaf fork no
  longer carries a row per module in those three Sunrise files. An entry that
  is not on disk, or that still has a row in any of the three (as every Sunrise
  seam does), fails the seam-coverage tests; delete a module's old rows when
  you list it. Unlike other seams it needs no `SEAM_DEFAULTS` pin: its row
  checks the entries instead. A fork others build on should not declare. See CUSTOMIZATION.md §4.

- **Provider seams can say "could not ask" instead of "nothing" (t-819).**
  `resolveEligibleProviders` takes an optional `{ onFailure: 'throw' }`.
  Under it, a fork resolver that throws, a registrar that failed, or an
  unreadable org policy throws the new `ProviderSeamUnavailableError` instead
  of answering "nothing eligible". The new `classifyProvidersByCredential`
  (`lib/orchestration/llm/provider-credentials.ts`) returns the rows
  `filterProvidersWithCredential` would keep, plus, separately, each row the
  credential resolver failed for, with its error. Both are for a caller that
  records its answer rather than acting on it. The defaults are unchanged:
  every call-time path still fails closed.

- **The agent form shows who picks a platform agent's provider and model,
  and can hand them back (t-818).** `GET /agents/:id`'s `platformAgent` gains
  `picksOwnBinding`, which is true on an agent whose definition picks its own
  binding (the clean-up assistant in core). It also gains
  `bindingFollowsPlatform`, which is true while the platform owns that binding
  (see Changed). On such an agent, the Model tab says whether the platform or
  the org decides its provider and model. Once the org owns them, "Let the
  platform choose" sends `PATCH { bindingOwner: 'platform' }` and takes the
  row the PATCH returns. That row is on the platform's pick, or stays where
  it was until the next maintenance pass if the platform can't pick right
  then. The control is disabled while the form has unsaved changes.

### Changed

- **Claude `inputTokens` now counts cached input (t-909).** Anthropic reports
  cache reads and writes apart from `input_tokens`; the provider now adds
  them back in, so `LlmUsage.inputTokens` (and `AiCostLog.inputTokens`) is the
  whole input on every provider, as it already was for OpenAI. A fork
  computing cost from `inputTokens` itself should pass the usage as
  `calculateCost`'s fourth argument, or it prices cache hits at the full
  rate. Anthropic's `system` is now sent as one text block per system
  message, which a fork's test asserting the old joined string will notice.
- **Erasure reaches the rest of what a run keeps (t-882).** Besides a run's
  input, trace, output and error, erasure now redacts its `supervisorReport`,
  its running-step `turns`, its cached step-dispatch `result` and its
  lease-event `metadata`, under the run's row lock; a run naming the person
  only in those rows is found too. The engine's writes of the report and the
  turns, and `recordDispatch`, now leave out anyone erased since the run
  started.
  `SCRUBBED_COLUMNS` (`lib/privacy/stale-writers.ts`, new in this release:
  see Added) lists the four too, so **a fork file that writes `AiWorkflowRunningStep`, `AiWorkflowStepDispatch`,
  `AiWorkflowExecutionLeaseEvent` or `supervisorReport` fails
  `stale-writers.test.ts` until it declares itself** with
  `registerStaleWriter()`. See `.context/privacy/data-erasure.md`.

- **Erasure hooks are told the subject's email and whether it is verified
  (t-944).** `ErasureExternalContext` and `ErasureTxContext`
  (`lib/privacy/erasure-hooks.ts`) gain required `email` and `emailVerified`,
  read from the user row. These are the same fields the export collector gets,
  so a fork table keyed by address can share one match between export and
  erasure, and delete by address only for a verified account. Hooks only read
  the context, so hook code is unaffected, but **a fork test that builds a
  context by hand stops compiling** until it adds the two fields. An install
  with a `cleanupExternal` hook makes one extra user-row read per erasure. See
  `.context/privacy/data-erasure.md` ("What the FK cascade can't do").
- **The app export collector is told whether the subject's email is verified
  (t-934, #972).** `exportUserData()` now passes `emailVerified` to
  `collectAppSubjectData()` alongside `userId` and `email`, so a fork table
  keyed by address can hand rows over only to an account that proved the
  address. The scaffold `lib/app/data-export.ts` is unchanged: to read the
  flag, add `emailVerified: boolean` to your own `AppSubjectQuery`. A
  collector that spreads its whole argument into a query will now see the
  extra field. See `.context/privacy/data-export.md` ("Extending It").
- **The workflow builder's save, publish and discard are versioned, and
  `If-Match` is required (§122, t-900).** `GET /workflows/:id` returns
  `definitionVersion` (the draft or published snapshot the builder edits, and
  which version is published). `PATCH /workflows/:id` with `draftDefinition`
  (including `null`), `POST /workflows/:id/publish` and `POST
  /workflows/:id/discard-draft` must send it back as `If-Match`: `428
  PRECONDITION_REQUIRED` without, `412 STALE_RECORD` once the workflow moved
  on, an erasure included, nothing written. **API clients must read before
  they save, publish or discard.** A `PATCH` of other fields alone, a
  rollback and a create are unchanged. The builder shows the reload prompt
  with a **Copy my changes** option (`StaleSaveNotice` gains
  `onCopyChanges`). An address typed into a freshly loaded builder is now
  saved even if its owner was once erased; an erased approver id is still
  stripped. A new workflow copied from a stored one (a custom template,
  Duplicate, save-as-template) sends `copiedFrom: { workflowId,
  definitionVersion }` on `POST /workflows` and is refused with 412 when that
  source moved on; `GET /workflows/templates` gives each of the org's own
  templates its `copySource`. A `PATCH` that sends a draft writes its
  other fields in the same update, after the check, and one that clears the
  draft is now audited as `workflow.draft.discard`. `AiWorkflowWithVersion` gains `definitionVersion`;
  `lib/orchestration/config-versions.ts` gains the workflow's version and
  lock. Backup seals now cover workflow definitions' addresses too, so a
  sealed import strips only people erased since its `exportedAt` from them,
  and a bundle sealed by an earlier build of this release no longer
  verifies (every erasure counts, as for an unsealed bundle); no released
  bundle was ever sealed. The stale-writer manifest's `pending` anchor,
  `PendingStaleWriter` and `StaleWriterTask`, added earlier in this release,
  are gone again: §122 has converted every writer. See `.context/privacy/data-erasure.md` ("The workflow
  builder").

- **Saves of the escalation list, a webhook subscription and a schedule are
  versioned, and `If-Match` is required (§122, t-899).** `GET /settings`
  returns `escalationVersion`; webhook subscriptions and schedules carry
  `version` in their lists and single reads (a field, not an `ETag`). `PATCH
  /settings` with `escalationConfig`, `PATCH /webhooks/:id` and `PATCH
  /workflows/:id/schedules/:scheduleId` must send it back as `If-Match`:
  without it they answer `428 PRECONDITION_REQUIRED`, and when the record
  changed since it was read, an erasure included, `412 STALE_RECORD` with
  nothing written. **API clients must read before they save.** A settings
  PATCH that does not write `escalationConfig` is unchanged. These routes no
  longer refuse an address ever erased: one typed into a freshly loaded form,
  or a create, is saved. New `StaleRecordError`, `PreconditionRequiredError`
  and their codes in `lib/api/errors.ts`; the mechanism, for forks, is
  `lib/api/record-version.ts`. `refuseErasedSubjects` is removed from
  `lib/privacy/erased-subjects.ts`: use the versioned save, or
  `findErasedSubjects`. See `.context/privacy/data-erasure.md` ("Saves of a
  record that moved on").

- **A backup this install sealed keeps contacts re-added after an erasure
  (§122, t-902).** Exports now stamp `exportedAt` before reading and carry
  `exportSeal`: an HMAC keyed by `BETTER_AUTH_SECRET` over `exportedAt`, the
  exporting org, and the subscriptions' and escalation list's addresses
  (`lib/orchestration/backup/export-seal.ts`). Imported into the same org with
  the seal intact, the email subscriptions and escalation list are stripped
  only of people erased since `exportedAt`, so an address an admin re-added
  after an older erasure survives a restore, with a warning counting such
  addresses. Unsealed bundles (every one exported before this), another
  install's or org's, and edited ones still strip anyone ever erased; a seal
  that does not verify is reported. Workflow definitions joined the seal in
  t-900.
  Rotating `BETTER_AUTH_SECRET` unseals earlier bundles, and environments
  sharing one share seals. See `.context/privacy/data-erasure.md`
  ("Backup import").

- **Actions on a run read and write it under its row lock (§122, t-901).**
  Approve, reject and retry-step now take the run's row lock before reading
  its trace (`withRunRowLocked()`, `lib/orchestration/engine/run-row-lock.ts`),
  so a copy read before an erasure cannot write the person back. A scheduled
  run now blanks anyone erased since the tick read its schedule rather than
  anyone ever erased; the schedule routes still refuse an erased address until
  t-899, so nothing reaches a template that way yet. An approve, reject or
  retry-step that waits past the lock's bound answers 409 ("the run is busy;
  nothing was changed") rather than 500. See `.context/privacy/data-erasure.md` ("Actions on a run").

- **Deliveries and email sends leave out people erased since their copy was
  taken (§122, t-886).** Every webhook and event-hook delivery attempt, first
  or retry, and the escalation email now hold erasure's subject locks across
  the send and check for erasures **since** their copy was taken — the oldest
  of the subscriptions', hook row's or settings' read, the delivery row's
  creation, and the start of the run its payload names
  (`sendHoldingSubjects()`, `lib/privacy/stale-sends.ts`).
  A delivery to an erased address, or about an erased person's activity, is
  stopped as erasure stops one (`stoppedByErasure`, never retried); one naming
  them only as an admin acting is sent without who acted. The
  `send_notification` step's check moves from every erasure ever to erasures
  since its run started, so **an address re-entered after an older erasure is
  emailed again** — except one resolved from an earlier step's output, whose
  source erasure never scrubs, which still counts every erasure. `findErasedSubjects()` takes a `since` option for a fork's
  own sender of a copy. A delivery naming someone holds a database connection
  while it waits for an erasure's locks (up to 30 s), and an email for its send
  (15 s); a webhook or hook post goes after the decision commits. A check that
  cannot run is retried without counting against the delivery's attempts, for
  the row's first hour. See
  `.context/privacy/data-erasure.md`.

- **A platform agent's `defaultBinding` is handed a shared provider catalogue
  (t-816).** `PlatformAgentDefinition.defaultBinding` is now called as
  `(db, catalogue)`. The new `PlatformAgentCatalogue`
  (`createPlatformAgentCatalogue()` in
  `lib/orchestration/agents/platform-agents.ts`) holds the active provider and
  model rows, each read once on first use. The `platformAgents` maintenance
  job shares one catalogue across every org it visits in a run, so a pass over
  N orgs reads those tables once, not N times. A drifted org's reconcile also
  reuses the picks its drift check got, rather than asking for them again. A
  one-argument `defaultBinding` still type-checks and works.
  **Forks:** if you implement one, read rows from `catalogue`, and use the
  seams' "could not ask" forms (see Added).

- **Version restore leaves a platform-owned provider and model alone
  (t-821).** While the platform owns a platform agent's binding
  (`bindingOwner: 'platform'`), `POST /agents/:id/versions/:versionId/restore`
  no longer brings back the snapshot's provider, model or provider
  configuration, and doesn't check that provider against the org's approved
  providers. The version's fallbacks are still restored, minus the current
  primary, and still checked. Before, restoring any org setting, such as the
  budget, also froze the agent on an older pick and made the binding the
  org's. If that pick's provider had since been revoked, the whole restore was
  refused. Once the org owns the binding, a restore brings all of them back as
  before. The Versions tab's confirm dialog says which fields come back in
  each case. On such an agent a restore that races a reconcile or a hand-back
  now returns 409 rather than undoing it.

- **An agent's fallbacks never include its own primary (t-954).**
  `resolveAgentProviderAndModel` drops the resolved primary's slug, and any
  repeat, from an agent's explicit `fallbackProviders`, keeping the rest in
  order. So a fork's eligibility rule (`registerProviderEligibility`) is no
  longer asked about the primary as one of its own fallbacks under `source:
  'explicit'`. `getProviderWithFallbacks` also tries each slug once. The
  state arose when the reconcile moved a platform-picked primary onto a listed
  fallback (t-798), or when an inherited primary was a listed one. A list that
  named only the primary is now an empty explicit list, not the system fill.

### Removed

- **`refuseErasedSubjects`** (`lib/privacy/erased-subjects.ts`, added in
  0.15.0). A save that must not write an erased person back now uses a
  versioned save (`lib/api/record-version.ts`); a fork's own check uses
  `findErasedSubjects`, which takes a `since` option. See the §122 entries
  under Changed.

### Fixed

- **A wrongly typed subject-source declaration is dropped, not thrown
  (t-787).** `registerAppSubjectSources()` called `.trim()` on whatever it
  was given, so a non-string `model` or `description`, or a `null` source or
  exclusion, threw out of `initAppSubjectSources()`. The tier was rolled back
  and `exportUserData()` refused every request for the life of the process.
  Such a row is now dropped with a `subject-sources: declaration rejected`
  log, like any other malformed row, and the coverage guard names the model.
  An exclusion is now stored as exactly `{ model, reason }` with the reason
  trimmed, so extra fields a fork passed no longer reach the bundle's
  `meta.excluded`, and `getAppExcludedSubjectSources()` returns copies. Both
  registries are now built on `createDeclarationRegistry()`
  (`lib/privacy/declaration-registry.ts`); their exports are unchanged. In
  both, a contribution that is not an object, has a non-string `tier`, or has
  a `sources` / `excluded` that is not an array is now rejected with a log
  rather than throwing; a non-string `tier` had also let a second tier claim a
  model another tier already owned. A source's `description` is stored
  trimmed, so `meta.app` shows what was checked. The `App*SourceContribution`
  and `AppExcluded*Source` types are now aliases of the shared
  `DeclarationContribution` and `DeclaredExclusion`, with the same shape.

- **The clean-up agent stays put while a fork resolver is down (t-819).**
  Since t-798, a fork's eligibility or credential resolver that threw during
  a maintenance pass moved the clean-up agent to inherit and wrote a version
  row. The next pass moved it back and wrote another. `pickCleanupBinding`
  now leaves the binding where it is, and the job asks again next pass. This
  happens when the eligibility resolver fails, or when the credential
  resolver fails for a provider whose model would have won. A credential
  failure for any other provider can't change the pick, so the pick goes
  ahead. The pick also asks the eligibility rule before the credential
  resolver now, so the resolver is only asked about providers the org may
  use. **Forks:** a credential resolver that throws for a provider it doesn't
  serve keeps the clean-up agent off that provider for as long as it would
  have won, with a warning every pass saying so. Answer with no key for such
  a provider instead.

- **A run's supervisor verdict history is kept (t-925, t-951).** Two
  overlapping retroactive reviews of one run both stay in
  `supervisorReport.previousVerdicts[]`, and an in-workflow supervisor step
  that runs again on a retried run archives the verdict it replaces instead of
  dropping the history. `POST …/executions/:id/review` now answers **409**,
  writing nothing, when the run was retried during its model call.

- **A tool call with invalid arguments names the field on a dev server
  (t-946, #1058).** `CapabilityValidationError`
  (`lib/orchestration/capabilities/base-capability.ts`) is now recognised by
  `instanceof` across module graphs, so a capability loaded from a different
  graph under `next dev` returns `invalid_args` with the field at fault, not a
  generic execution failure. Production was unaffected.

- **Agent-opened turns work on Claude agents (t-937).** An `openingTurn` now
  reaches Anthropic as the request's last turn: a user turn headed as an
  instruction from the application, not the person's words. Before, it was
  folded into the system prompt, so a new conversation sent no messages (a
  `400`), a history ending on a reply was read as a prefill, and on a thinking
  agent a history ending on a tool result was rejected. A tool call left
  unanswered at the end of history, without its thinking blocks, is sent to a
  thinking request as a text note of the call and its result. New optional `turnInstruction` on
  `LlmMessage`, which a custom provider may honour; OpenAI-compatible providers
  are unchanged. The stored transcript is unchanged.
- **The owner-classification test sees a fork's user columns named for their
  role (§115, #1069, #1067).** A `String` column named `…UserId`
  (`respondentUserId`) now counts as a user link, so its model must be
  classified and may name it as its owner. Before, the test skipped such a model
  and refused a classification of it. For a user id named any other way, put a
  `/// owner-classification: user-id` doc line above the field. A comment
  mentioning `@relation` no longer hides a column. **A fork with an unclassified
  `…UserId` model will now fail that test** until it classifies the model in
  `lib/app/owner-classification.ts`. See `.context/auth/authorization.md`.
- **Pairwise verdicts refuse unfinished runs (t-938, #923).** `POST
  /experiments/:id/verdicts` now answers `400` unless both variants' runs have
  completed, naming each unfinished run and its status in `details.runs`.
  Before, it judged queued, running, failed or cancelled runs and overwrote the
  stored verdict with a comparison of partial results.
- **`RouteErrorBoundary` shows "Session Expired" only when the session is gone
  (t-939, #1066).** With `checkSession`, the sign-in card now needs a null
  session or a `401` from the lookup. An auth outage or a rejected lookup keeps
  the normal card and its retry, and is logged. A later error that finds a
  valid session clears the card. See `.context/ui/components.md`.

### Security

- **dompurify 3.4.17 clears three alerts** (#1083, in t-952):
  GHSA-cg2g-xh64-v4q7 (critical, a `SAFE_FOR_TEMPLATES` bypass in shadow-root
  content), GHSA-mrv2-3pqr-j5jr (high, `IN_PLACE` hooks leaving event
  handlers armed) and GHSA-c6gr-qvv4-5v3f (low, under
  `PARSER_MEDIA_TYPE: application/xhtml+xml`). Sunrise's own call, the Learn
  page's Mermaid diagrams, uses the SVG profile and none of those options;
  Mermaid shares the same copy.
- **fast-uri 3.1.9 clears four alerts** (#1107): GHSA-wjr9-j795-jxcr and
  GHSA-w74x-v6f9-j3xg (medium, host confusion and scheme spoofing) and
  GHSA-333x-w4r6-6crp and GHSA-xhq7-xmqj-769h (low). It comes in through
  `ajv`, lockfile only.

## [0.15.0] — 2026-10-21

> **Alpha release.** Twenty-first tagged Sunrise release. **MINOR bump**. It
> completes the multi-tenancy phase: the external plane (§109), per-org quotas
> (§110), the org-admin console (§111), within-org owner isolation (§115) and
> vendor support access (§121). It also carries an erasure programme (account
> deletion that is recorded first and finished in the background, and an
> erased person kept out of deliveries, configs and runs), split input and
> output prices on Model Matrix rows, URL secrets kept out of logs, traces,
> audit rows and analytics, and Next 16.4. Measured against `v0.14.0`: 62 PRs
> merged, no direct commits, 53 issues closed; the suite is 1,373 files and
> 29,100 tests.
>
> **`TENANCY_MODE=single` stays the default.** Entries that apply only at
> `multi` say so. None of the five features has been checked against a
> deployed `multi` install: §109's check was waived by an owner ruling, §110
> and §115 leave it to a fork's first `multi` install, and §111 and §121
> record none. Their behaviour is proved by their tests and the tenancy smoke
> only.
>
> ## What a fork has to do
>
> **Seventeen migrations, then `npm run db:seed`.** Eight take locks that
> scale with table size, so apply them off-peak on a large install. Four are
> on the two delivery tables, `ai_webhook_delivery` and
> `ai_event_hook_delivery`: `delivery_destination` re-creates their parent
> foreign keys, which scans both to validate; `delivery_destination_index`
> builds two indexes on `ai_webhook_delivery` and `delivery_payload_index` a
> GIN index on each table, all without `CONCURRENTLY`; and
> `delivery_stopped_by_erasure` backfills both with a `LIKE` scan. The other
> four index tables that grow with use, also without `CONCURRENTLY`:
> `ai_cost_log_org_created_at_index` on `ai_cost_log`;
> `audit_log_support_grant` on `ai_admin_audit_log`, kept for ever by default,
> where it also validates a new foreign key by scanning; and
> `user_pending_erasure` and `user_pending_erasure_index` on `user`, blocking
> sign-ups and profile updates while each builds. All seventeen, in order: `20261008120000_delivery_destination`,
> `20261011120000_delivery_destination_index`,
> `20261013120000_ai_cost_log_org_created_at_index`,
> `20261013120000_delivery_payload_index`,
> `20261014120000_provider_model_split_prices`,
> `20261014130000_provider_model_price_pair`,
> `20261015120000_ai_agent_binding_owner`,
> `20261015150000_delivery_stopped_by_erasure`,
> `20261015160000_delivery_payload_gin_no_fastupdate`,
> `20261016120000_org_support_grant`,
> `20261017120000_audit_log_support_grant`,
> `20261017130000_webhook_delivery_send_generation`,
> `20261017140000_user_signup_record`,
> `20261017150000_webhook_subscription_outlives_creator`,
> `20261017160000_erasure_receipt_email_hash_index`,
> `20261019120000_user_pending_erasure` and
> `20261019230000_user_pending_erasure_index`. The seed's new
> `022-delivery-destinations` unit fills each delivery's `destination` from its
> current subscription or hook, where that still exists. The seed also
> rewrites the fourteen document-cleanup capabilities' `functionDefinition`,
> gives split prices to the seeded hosted chat models an admin has not
> customised, updates the model auditor's capability definitions, and
> publishes a new version of the provider-model audit workflow.
>
> **Single-tenant installs that invited people into another org:** run
> `npm run db:tenancy:install-floor` once (it refuses at `multi`).
>
> **At `TENANCY_MODE=multi`:**
>
> - **Org admins now run their org's sections of the admin console** under
>   Sunrise's default policy, and can invite people into their org. A fork's
>   own routes and pages stay platform-only until it declares them
>   `tier: 'org'` or lists them through `lib/app/admin-tier.ts`. **If your
>   fork replaced `canAdminister`, gate it on `scope.tier`:** a policy that
>   admits on `viewer.orgRole` alone now admits org admins to every admin
>   surface, the layout included.
> - **A customer org's configs may name only env vars starting
>   `ORG_<ORG ID>_`.** A binding that names any other env var stops working;
>   move its value and update the binding.
> - **Storage.** Agent uploads land under `orgs/{orgId}/` and are private by
>   default. On S3 set `S3_OBJECTS_PRIVATE_BY_DEFAULT=true` or
>   `S3_USE_ACL=true`; on Vercel Blob such a binding is refused until it sets
>   `public: true`.
> - **Outbound fetches made for a customer org** (knowledge URL import,
>   webhooks, `external_call`, `call_external_api`) refuse a host that resolves
>   to a private, loopback or link-local address.
> - **A memberless user with no signup record is no longer healed into the
>   install org** at sign-in; a platform admin adds them. `activeOrgForSession()` can return a `null`
>   org.
> - **Backup** export and import leave the shared part out unless `shared=true`
>   and the caller is in the install org.
> - **`globalMonthlyBudgetUsd`** is again one ceiling across every org, where it
>   had been acting as a per-org cap.
>
> **Your type-check and `validate` will flag:** `RouteErrorBoundary`'s
> `reset` prop, now `retry`; the newly required `orgTierPages` prop on
> `<AdminHeader>` and `viewerTier` on `AdminSidebar`; and hand-built router
> mocks (`npm run check:router-mocks`), to be rebuilt with
> `createMockRouter()`. **They will not flag a missing `<AdminTierGate>`**,
> which is new: a fork that keeps its own `app/admin/layout.tsx` must add
> `<AdminTierGate viewerTier orgTierPages>` as Sunrise's layout does.
>
> **Changes a build will not catch:**
>
> - **The owner layer (§115).** For a guarded caller the policy narrows to
>   one user (under the default policy, anyone but a platform admin or an
>   `admin` API key), in every mode: a list, count, aggregate or returning
>   write of memories, conversations, messages, workflow runs, evaluations or
>   datasets without an owner filter throws `OwnerReadRefusedError` (a 404),
>   and an unfiltered `findFirst` is silently narrowed to the caller's own
>   rows. Confine the query with the visibility helpers or
>   `session.subjectFilter`, or wrap a deliberate cross-owner read in
>   `runAcrossOwners(reason, fn)`.
> - **Account deletion.** A route that deletes an account should call
>   `requestUserErasure()`. Both `DELETE` user routes may now answer
>   `202 { pending: true }` or `409`. Erasure hooks, `cleanupExternal`
>   included, may run more than once, in another process: make them
>   idempotent.
> - **Spend caps** now hold every paid AI call, not only chat, so an install
>   with a global cap will see workflows, evaluations and ingestion stop at it.
>   Chat's `budget_exceeded` is now the agent's own cap only, beside new
>   `org_budget_exceeded` and `global_budget_exceeded`.
> - **Seams.** An `initApp*` registration seam that returns a promise is
>   refused as if it had thrown. An erasure hook registered from `initApp()`
>   now actually runs.
> - **Behaviour.**
>   - A webhook `send_notification` step now POSTs to its `webhookUrl`, whose
>     host must be in `ORCHESTRATION_ALLOWED_HOSTS`.
>   - A required text field holding only spaces is now a `400`.
>   - A unique violation other than the user email answers `400
>     VALIDATION_ERROR`, not `EMAIL_TAKEN`.
>   - Protected and auth routes match on whole path segments.
>   - An experiment variant with `agentVersionId` is refused.
>   - An `admin` API key stops working while its owner is not a platform
>     admin.
>   - Delivery `subscription` / `hook` and `AiWebhookSubscription.createdBy`
>     can be `null`.
>   - `getStorageClient()` returns a guarded wrapper, and `orgs/` is a
>     reserved key root in every mode.
> - **Costs.** Embeddings on Google, Mistral and Cohere models are costed
>   instead of recorded at $0, and a Model Matrix row with split prices
>   records chat turns at its input and output rates.
> - **Logs and analytics.** The logger reduces every outbound URL it writes to
>   origin and collapsed path, and Plausible now loads `script.manual.js`.
> - **Overlays animate** now that `tw-animate-css` is installed.
> - **CI** test jobs now time out (30 minutes per `test-full` shard, 60 for
>   `test-changed`). If yours pass slower than that, raise
>   `CI_TEST_TIMEOUT_MINUTES`.
>
> **Dependencies.** Next 16.4.2, vitest 5.0.5, vite 8.3.5, Prisma 7.10.1,
> mermaid 12.2.0 and the rest of October's minor and patch bumps; `undici` 7
> is now a direct dependency, and `@sentry/nextjs` 11.6 brings `@sentry/cloudflare` with it.
> **Next 16.4's `next dev` keeps its agent rules in `AGENTS.md`**, no longer in
> `CLAUDE.md`. Sunrise now commits `AGENTS.md` and ends `CLAUDE.md` with an
> `@AGENTS.md` import in place of the old block. If your `CLAUDE.md` still has
> that block, take Sunrise's ending and commit the `AGENTS.md` your `next dev`
> writes. The `prisma` → `mysql2` override from 0.14.0 is gone: Prisma pins a
> patched `mysql2` itself, so a fork that copied the override can drop it.
> Prisma 7.10.1 also fixes the `deepmerge-ts` alert that 0.12.0 said only
> Prisma 8 would fix.
>
> **Dependency alerts accepted for this release:**
>
> - `postcss-selector-parser` (moderate), under `@tailwindcss/typography`.
>   The fix is in a new major version the plugin does not yet accept, and the
>   plugin parses only the app's own CSS, at build time.
> - `sprintf-js` (moderate), under `mammoth` → `argparse`. No patched
>   release exists, and only mammoth's command-line tool uses argparse, which
>   Sunrise never runs.
> - `braces` / `micromatch` / `fast-glob` (high), under
>   `@next/eslint-plugin-next`. Lint-only, with no fixed release in the
>   plugin's range.

### Added

- **Account deletion is recorded before it starts, and finished if the
  request is not** (t-842). `requestUserErasure()` in
  `lib/privacy/erasure-requests.ts` records the deletion on the `User` row and
  disables the account in one transaction (sessions deleted, `AiApiKey`s
  revoked, sign-in refused), then runs `eraseUser()`. If the erasure fails or
  the request is killed, the new `pendingErasures` maintenance job
  (`processPendingErasures()`) finishes it. `User` gains five columns
  (`erasureRequestedAt`, `erasureRequestedBy`, `erasureReason`,
  `erasureAttempts`, `erasureNextAttemptAt`; migrations
  `20261019120000_user_pending_erasure` and
  `20261019230000_user_pending_erasure_index`). An API key whose owner is
  being deleted is refused. `exportUserData()` leaves out
  `erasureRequestedBy`, `erasureAttempts` and `erasureNextAttemptAt`, and
  `eraseUser()` clears the person's id from `erasureRequestedBy` on others'
  pending erasures. Also exported: `erasureBackoffMs()`,
  `ERASURE_LEASE_MS`, `ERASURE_MAX_BACKOFF_MS`, `ERASURES_PER_RUN`, and
  `refuseIfErasurePending()` from `lib/auth/config.ts`. Both `DELETE` user
  routes now answer `409` when another attempt already holds the deletion, and
  the tick's `backgroundTasks` list gains `pendingErasures`. See
  `.context/privacy/data-erasure.md` → "Pending erasures". **Forks:** a route
  of yours that deletes an account should call `requestUserErasure()` rather
  than `eraseUser()`. Your erasure hooks may now run again in a later
  attempt, so make them idempotent.

- **An account deletion answers within a request budget, and `202 pending`
  when the erasure needs longer** (t-845). `eraseUser()` takes an optional
  `deadline`: it stops at the next safe point once that passes and throws the
  new `ErasureDeferredError` (exported from `lib/privacy/erase-user.ts` and
  `lib/privacy/erasure-deadline.ts`); without one it behaves as before.
  `requestUserErasure()` erases within `ERASURE_REQUEST_BUDGET_MS` (8 s,
  overridable with the `ERASURE_REQUEST_BUDGET_MS` env var) and otherwise
  returns `{ status: 'pending', requestedAt }`, leaving the maintenance tick to
  finish it; the retrier has no deadline and runs each attempt to the end.
  Only a timeout after the deadline is a deferral (`isTimeoutError()`
  decides); any other error is a failure. A deferral does not count toward
  `erasureAttempts`. `boundLockWaits()` takes an optional `{ statementsToo }`
  that caps `statement_timeout` as well. Both `DELETE` user routes answer
  `202` with `{ pending: true, requestedAt }` in that case. `GET /api/v1/users`
  and `UserListItem` gain `erasureRequestedAt` (optional on the type).
  `waitForSubjectLocks()` takes `{ maxWaitMs }`,
  `preRedactSubjectFromDeliveries()` a statement runner and
  `preRedactSubjectFromRuns()` a deadline, all optional. See
  `.context/privacy/data-erasure.md` → "Pending erasures". **Forks:** a client
  of the delete routes should treat `202` as success. Your `cleanupExternal`
  hooks may run more than once, in another process, so make them idempotent.

- **`lib/api/server-load.ts`: `requireServerData()` and `loadServerData()`,
  for reading internal API routes from a server component** (t-861, #518).
  `requireServerData()` returns a page's main data or throws a
  `ServerLoadError` to the route's error boundary; with `{ notFound: true }` a
  404, or a 400 whose validation error names only the `id`, renders the
  not-found page, and no other failure does.
  `loadServerData()` never throws and returns a typed failure, for a panel the
  page can live without; render `<LoadFailedNotice>` from
  `components/admin/load-failed-notice.tsx` in its place. Its
  `{ expected: [403] }` option returns a status the caller handles itself
  without logging it. `requireAllServerData()` reads every page of a list route
  (or throws), for options a form must offer in full. All three log every
  other failure, and let Next's own control-flow errors through. See `.context/api/examples.md` → "Loading a page's data".
  **Forks:** use these in your own admin pages rather than a try/catch that
  returns `[]`.

- **`lib/app/erasure.ts` → `initAppErasureHooks()`, a seam for erasure cleanup
  hooks** (t-854, #691). `getErasureCleanupHooks()` runs it once before its
  first read, through `createAppInitGate`, so a throw rolls its hooks back and
  is logged. The registry is now held on `globalThis` too. Before, it was a
  plain module `Map`, and `instrumentation.ts` loads in a different module graph
  from the route handlers that call `eraseUser()`: a hook registered from
  `initApp()`, as `.context/privacy/data-erasure.md` said to, was never run,
  and nothing was logged. **Forks:** a hook registered from `initApp()` now
  runs with no change on your side; moving it into `initAppErasureHooks()` is
  the documented place and adds the rollback.
- **`GET /api/v1/admin/orchestration/maintenance/tick`, for Vercel Cron**
  (t-844). Vercel Cron only sends a `GET` with `Authorization: Bearer
  $CRON_SECRET`; set `CRON_SECRET` to an admin API key and it drives the tick
  with no proxy. The `GET` accepts an admin API key only and refuses a browser
  session with `403`, so a cross-site link cannot make a signed-in admin fire a
  tick. `HEAD` answers `405` rather than running the `GET`. `POST` is
  unchanged. See `.context/deployment/platforms/vercel.md`.

- **A user whose signup's membership write failed is healed into the org
  that invited them** (t-838). `User` gains `signupOrgId` and `signupOrgRole`
  (enum `OrgRole`, both nullable, no FK): the membership the signup decided,
  written by `userCreateBeforeHook` in the same INSERT as the user and cleared
  in the transaction that writes the membership (new
  `writeNewUserMemberships()` in `lib/tenancy/membership.ts`). The sign-in
  self-heal (`activeOrgForSession`) heals from it in either mode: an invitee
  lands in the inviting org, an uninvited signup in the install org. At
  `TENANCY_MODE=multi` a user with no record (created by hand, or left with
  no org by `eraseOrg` or a removal) is still refused until a platform admin
  adds them. Migration `20261017140000_user_signup_record`. Both fields are
  better-auth `additionalFields` with `input: false` and `returned: false`, so
  a sign-up or update body carrying either is a 400. Any other membership
  write pays a surviving record first and clears it (`healSignupRecord()`,
  called by `addMember`, `createOrg` and `syncInstallMembershipRole`), so the
  invitation is neither lost nor healed back after a removal;
  `db:tenancy:install-floor` heals a surviving record the same way.
  **Forks:** a fork that creates users without better-auth's hooks writes no
  record, and its users heal as before; one that writes `OrgMembership` rows
  directly should call `healSignupRecord()` first.
- **`npm run db:tenancy:install-floor`** (t-835) gives every user without an
  install-org membership one, by the platform-role rule. #872's floor is
  written at signup only, so a user invited into another org before it
  shipped still loses everything when that org is suspended. **Single-tenant
  installs that had such invitations should run it once.** It writes nothing
  on a second run and refuses at `TENANCY_MODE=multi`. New
  `backfillInstallMemberships()` in `lib/tenancy/membership.ts`.
- **Every admin audit row made in a support session names the grant and the
  org** (§121 t-825). `AiAdminAuditLog` gains `supportGrantId` (FK to
  `OrgSupportGrant`, `onDelete: SetNull`) and `supportOrgId` (no FK, so an
  erased org's support rows stay marked in the vendor's log). Migration
  `20261017120000_audit_log_support_grant`. `logAdminAction()` fills both from
  the tenant context, so no caller changes; `AdminAuditEntry` gains an optional
  `support` for a caller acting on a session from outside one (the switch
  route's `support.enter`). `GET /api/v1/admin/orchestration/audit-log` rows
  gain `supportOrgId` and `supportGrant` (with its org), and the route takes
  `support=only|none` and `supportGrantId`; the Audit Log page marks and
  filters support rows. New `GET /api/v1/orgs/[id]/support-grants/activity`
  (`listSupportActivity()` in `lib/tenancy/support-grants.ts`) lists the rows
  made under the org's own grants, and the Support access page shows them.
  **Forks:** an audit row written straight to `prisma.aiAdminAuditLog`
  rather than through `logAdminAction()` is not stamped.
- **A platform admin enters a customer org under its open support grant**
  (§121 t-824). At `multi`, `enterSessionOrg` admits a platform admin who is
  not a member to an org whose grant `verifiedSupportGrant()` (new, in
  `lib/tenancy/entry.ts`) finds: open, its org active, not the install org,
  and its granter still an OWNER of the org. It is re-read on every request,
  for the resolver header and `activeOrgId` alike; API keys never take it.
  The entry is a new source, `'support'` (on `OrgEntry` and
  `TenantContextSource`), with role `ADMIN` and a new `support` field
  (`SupportEntry`: `grantId`, `level`, `expiresAt`) on the entry and the
  tenant context. **The support principal presents as an org ADMIN who is not
  a platform admin:** the guards and `sessionPrincipal` replace the platform
  role with the default user role on the principal and on the handler's
  session (new `lib/auth/support-principal.ts`), so a fork policy or handler
  that reads `isPlatformAdmin` answers false. A `READ_ONLY` grant refuses
  every write in both guards before the handler runs. `POST
  /api/v1/orgs/switch` accepts an org with an open grant for a platform admin,
  writes a `support.enter` audit row, and its response gains `support`
  (`null` for a member's switch). New `requestSupportSession()` in
  `lib/auth/admin-page-viewer.ts` feeds a banner across the admin layout, with
  an ended state once the grant ends. The Organisations page offers **Enter as
  support**, and `GET /api/v1/admin/orgs` lists a grant only while its granter
  is still an OWNER. `DELETE /api/v1/users/me` refuses inside a support
  session, and so does `orgForMint()`: no credential (embed token, invite
  token, MCP key, API key) is minted under a grant. The maintenance bypass
  asks about the platform admin's own role inside a support session.
  **Forks:** a handler that must know it is serving support reads
  `getTenantContext()?.source === 'support'`; the principal deliberately does
  not say.
- **An org's OWNER grants and revokes vendor support access** (§121 t-823). New
  model `OrgSupportGrant` with enum `SupportGrantLevel` (`ADMIN`, the default,
  or `READ_ONLY`), a system model beside `OrgMembership`: a reason, an expiry
  (24 hours by default, 7 days at most) and who granted and revoked it. New
  routes `GET`/`POST /api/v1/orgs/[id]/support-grants` and
  `DELETE /api/v1/orgs/[id]/support-grants/[grantId]`, with the rules in the
  new `lib/tenancy/support-grants.ts`: only an OWNER of the org, acting in it,
  may grant (platform standing never counts); a new grant replaces the open
  one; refused at `single`, for the install org and for a suspended org. New
  org-tier page `/admin/support-access` (nav at `multi` only; `CORE_ADMIN_SECTIONS`
  gains `support-access`). `GET /api/v1/admin/orgs` rows gain `supportGrant`.
  Both privacy manifests list the model. Entry under a grant is t-824's, above.
  **Forks:** run the migration; a fork page may not sit under
  `/admin/support-access`.
- **A fork lists its own admin pages as org-tier** (t-817): the new
  `lib/app/admin-tier.ts` seam (`initAppOrgTierAdminPages()`, ships empty)
  calls `registerOrgTierAdminPage(pattern)` from `lib/auth/admin-tier.ts`, and
  `orgTierAdminPages()` in the new `lib/auth/org-tier-admin-pages.ts` returns
  core's `ORG_TIER_ADMIN_PAGES` plus the fork's, so an org admin may open a fork
  page without an edit to a core file. The fork's init runs on the server
  only; the admin layout hands the list to `<AdminTierGate>` and
  `<AdminHeader>`, which take a new required `orgTierPages` prop. A throw
  opens none of the fork's pages. The registrar refuses a pattern the matcher
  cannot read, a dynamic first segment, and any pattern inside one of core's
  sections (new `CORE_ADMIN_SECTIONS`), so a fork's list cannot reach a core
  page. `adminPageTier()`'s `pages` argument is now required rather than
  defaulting to `ORG_TIER_ADMIN_PAGES`, which silently left the fork's pages
  out. The roster test now also fails when a listed `[x]` pattern names an
  unlisted literal page beside it, and when the fork's init threw.
  `/admin/orchestration/executions/live`, a redirect to the executions page,
  is now listed as org-tier for that reason. **Forks:**
  `tests/unit/lib/app/defaults.test.ts` has a new row for the seam — pin your
  pages there when you fill it.
- **`AiWebhookDelivery.stoppedByErasure` and `AiEventHookDelivery.stoppedByErasure`
  record that an erasure stopped the row** (t-809; migration
  `20261015150000_delivery_stopped_by_erasure`, which backfills rows already
  stopped). A manual retry and a DLQ replay now refuse on this column instead
  of on the `"(not retried: subject erased)"` wording at the end of
  `lastError`, so a later `lastError` write can no longer clear the stop, and a
  receiver's error text that ends in the same words no longer looks stopped.
  The migration marks existing rows by that wording once, so a row from before
  it whose text merely ended in those words is marked too.
  The wording stays on `lastError` for people to read. `isStoppedByErasure()`
  is gone from `lib/orchestration/webhooks/not-retried.ts`. **Forks:** a job
  or route of yours that retries or replays a delivery should refuse a row with
  `stoppedByErasure: true`, and one that writes `lastError` no longer needs to
  keep the suffix.
- **A fork pairs its own capability seeds with their classes** (#646): the new
  `lib/app/capability-seed-pairs.ts` seam (`APP_CAPABILITY_PAIRS`, ships
  empty) lists which class goes with which slug, and is spread into
  `capability-class-seed-parity`'s `PAIRS`, so a fork's capability seeds are
  held to their classes without editing a Sunrise test. That test now runs
  every seed against a strict recording mock client instead of reading seed source, so it checks every capability a seed writes,
  however the seed is written. **Forks:** a capability seed that the old
  source reader could not see (a hoisted const, a definition taken from the
  class) now fails the test until you pair it here. A seed must also run
  under the mock: one that calls a client method it does not model, uses the
  app's own client, or writes a capability through a nested write fails it,
  unless you list it in `APP_UNCHECKED_SEEDS` (same file, ships `{}`) with the
  reason it writes no capability.
- **`AiAgent.bindingOwner` records who decides a platform agent's provider
  and model** (t-798; migration `20261015120000_ai_agent_binding_owner`). It
  applies only to a platform agent whose definition picks its binding
  (`defaultBinding`, with no starting provider or model of its own); every
  other agent keeps `null`. It is `'platform'` while the agent follows the
  platform's pick, `'org'` once an admin sets either field, or `null` until
  classified. Agents from before this change are classified on their next
  reconcile, partly from their version history. `PATCH
  /api/v1/admin/orchestration/agents/:id` sets `'org'` when it changes
  provider or model, and so does version restore. The PATCH body also accepts
  `bindingOwner`: `'platform'` hands the binding back and reconciles the org at
  once, `'org'` takes it, and an unchanged or `null` echo is ignored. Forks: a
  route of yours that writes such an agent's provider or model should call
  `bindingOwnerAfterWrite` (`lib/orchestration/agents/binding-owner.ts`, with
  `picksOwnBinding` from `platform-agent-guard.ts`), or the platform will keep
  moving a binding your admin chose. The column is not agent config: the field
  registry lists it as a non-config scalar, so the agent form, agent export
  and backup bundles, and version snapshots leave it out. The org data export,
  which takes whole rows, includes it.
- **An org's OWNER/ADMIN can invite people into their org** (§111 t-813).
  New `POST /api/v1/orgs/[id]/invitations`, with the same admission as the
  members routes. It writes an invitation into the URL's org as a platform
  `USER`, and has no platform `role` or `orgId` in its body. New
  `checkInvitationInto()` in `lib/tenancy/lifecycle.ts` holds the rules: an
  `OWNER` invitation needs owner standing, and the install org and a suspended
  org are refused. A pending invitation into another org is refused, not
  re-targeted. Unlike the platform route, it never returns the invitation
  link: the invitee gets it by email only. `OrgLifecycleErrorCode` gains `ORG_NOT_ACTIVE`. A new org-tier
  **Members** page (`/admin/members`, nav shown at `multi` only) lists, invites,
  re-roles and removes the entered org's members. At `multi` the admin header
  names the org being acted in. `POST /api/v1/users/invite` is unchanged and
  stays the platform's. **Forks:** a `switch` over `OrgLifecycleErrorCode`
  meets the new code. See [Org endpoints](./.context/api/org-endpoints.md#invite-someone-into-the-org).
- **Admin tiers: a surface can declare it is the org's** (§111 t-810). New
  `tier` option on `withAdminAuth()` (`{ tier: 'org' }`), passed to the policy
  as `scope.tier`. New `lib/auth/admin-tier.ts`: `AdminTier`, the page roster
  `ORG_TIER_ADMIN_PAGES`, the route roster `ORG_TIER_ADMIN_ROUTES`, and
  `adminPageTier()`. New optional `NavItem.tier`. The default policy's
  `canAdminister` now admits an org OWNER/ADMIN of the entered org to a
  surface that declares `tier: 'org'`, as a session and at `multi` only.
  Undeclared surfaces stay platform-only, fork surfaces included. Which core
  surfaces declare it is t-811's entry under Changed. **Forks:** a `canAdminister` you replaced
  receives `scope.tier`. Ignoring it keeps org admins out (the safe failure),
  and a policy that admits on `viewer.orgRole` alone admits them everywhere,
  so gate on the tier. `AdminSidebar` now requires a `viewerTier` prop.
  `proxy.ts` now sets an `x-sunrise-pathname` request header. See
  [Authorization → Admin tiers](./.context/auth/authorization.md#admin-tiers).
- **A fork classifies its own models for the owner layer** (§115 t-807): the
  new `lib/app/owner-classification.ts` seam (`initAppOwnerClassification()`,
  ships empty) and its primitive `registerAppOwnerClassification()` in
  `lib/db/owner-classification.ts`. A fork marks a model in `app.prisma` or a
  `framework-*.prisma` file `personal` (optionally `enforced`, so the owner
  layer checks it) or `not-personal` with a reason, using core's row shape and
  without editing `OWNER_CLASSIFICATION`. `ownerClassificationOf()`,
  `personalModels()` and `enforcedModels()` now return core's rows plus the
  fork's; new `allOwnerClassifications()` / `appOwnerClassifications()` read
  them. A fork cannot reclassify a core model, and a fork row may not carry
  `alsoVisible` or `ownerless` (both are core's per-model rules). With nothing registered the
  readers return exactly core's list. **Forks:** the classification test now
  audits your schema files too, so an unclassified model linked to a user or to
  a personal model fails it until you classify it in the seam. See
  [Authorization → The subject context and the owner classification](./.context/auth/authorization.md#the-subject-context-and-the-owner-classification-115).

- **The owner chokepoint** (§115 t-801): `lib/db/owner-extension.ts`
  (`withOwnerChecks()`), a second `$extends` layer over the tenancy client.
  For a caller the policy narrowed to their own rows, a list, count or
  aggregate of an enforced personal model must carry a `where` that confines
  it to rows the caller may read, a `findUnique` is checked on the row it
  returns, an unconfined `findFirst` is narrowed to the caller's own rows, a
  write that returns its row (`update`, `upsert`, `delete`,
  `updateManyAndReturn`) must be confined, and an `include` of one from any
  root must be confined too. A
  refusal throws the new `OwnerReadRefusedError`, which `handleAPIError`
  answers as a 404. A classification entry's `enforced: true` (and
  `enforcedModels()`) says which models it checks: `AiUserMemory`,
  `AiConversation` and `AiMessage` in this release (t-802 adds the second two:
  a message is checked through its conversation, a live share admits another
  member's conversation on a `withAdminAuth` request only — the surface a share
  consents to, where the read is audit-logged — and a checked read may follow the ownership relation
  without a `where` of its own; t-803 adds `AiWorkflowExecution` and the six
  evaluation and dataset models, and checks a to-one relation to a model whose
  owner column decides its row — a run's `dataset` — on the row it returns, as
  a `findUnique` is). A platform admin, a job, and any install with no narrowed caller
  get byte-identical queries. `SubjectEntry.readsShared` (absent means `false`)
  and `OwnerReader.readsShared` carry the surface. See
  [Authorization → The owner chokepoint](./.context/auth/authorization.md#the-owner-chokepoint).

- **The subject context and the owner classification** (§115 t-800), the two
  inputs of the within-org owner check. `lib/auth/subject-context.ts`:
  `withAuth` / `withAdminAuth` now run every handler inside `runAsSubject()`,
  and `getSubjectReadScope()` tells code below the route whose rows the caller
  may read (the policy's `subjectScope`, asked lazily and at most once per
  request). `runAcrossOwners(reason, fn)` marks a deliberate read across owners
  and logs its reason. `lib/db/owner-classification.ts` (`OWNER_CLASSIFICATION`,
  `ownerClassificationOf()`, `personalModels()`) says which models are private
  to one person and how each row's owner is reached, enforced against the core
  schema by test. The check that reads them is the owner chokepoint, below. See
  [Authorization → The subject context](./.context/auth/authorization.md#the-subject-context-and-the-owner-classification-115).
- **`GET /admin/orchestration/hooks/deliveries`** and **`GET
  /admin/orchestration/webhooks/deliveries`** (§109 t-739). Deliveries across
  every hook, or every subscription the admin may see, in any status,
  filterable by `status`, the parent's id and `orphaned=true` — the routes that
  reach a delivery whose hook or subscription was deleted, now that such
  deliveries are kept (below). The per-parent lists 404 once the parent is
  gone, and the dead-letter list shows only `exhausted` rows.
- **`'webhookDelivery'` joins `UNATTRIBUTED_READ_KINDS`** (§109 t-739), so
  `session.unattributedReads` and `UnattributedReads` gain a `webhookDelivery`
  key. A fork that builds that record by hand (in a test fixture, say) must add
  it; a fork policy's `canRead` `'unattributed'` arm is now also asked about
  webhook deliveries whose subscription was deleted, and decides who sees them
  in the dead-letter queue (`lib/orchestration/access/webhook-delivery-access.ts`).
- **`lib/app/org-export.ts` → `initAppOrgSources()`, and
  `registerAppOrgSources()` in `lib/privacy/org-source-registry.ts`** (§109
  t-737). A fork's own `orgId` tables can now go into the org export. Each
  source carries its own `fetch`, runs as the org after core's sources, and
  lands under a new `app` key in `exportOrgData()`'s bundle, with a summary in
  `meta.app`. Fork exclusions are appended to `meta.excluded`. With nothing
  registered, the bundle is unchanged (no `app` key and no `meta.app`), so
  `OrgExport.app` and `OrgExportMeta.app` are optional. A fork source reads with `ownedBy(orgId)`, now exported from
  `lib/privacy/org-sources.ts`, to match core's handling of `NULL`-org rows.
  If the fork's init
  throws, or registers a row the registry rejects that leaves its model
  uncovered, `exportOrgData()` throws
  `AppOrgDeclarationsUnavailableError` for every org; a `fetch` that does not resolve to an array throws
  `AppOrgSourceInvalidError`. The org-manifest coverage test unions the
  registry into its accounted set, so a fork's `orgId` model passes once
  registered instead of failing. The same test now also fails on any `orgId`
  model whose `Org` relation has no `onDelete: Cascade` or `SetNull`, a fork's
  included, because org erasure relies on the cascade.

- **A per-org monthly AI budget cap** (§110 t-788). `Org.settings` gains a
  `quotas` slice holding `monthlyBudgetUsd`. A platform admin writes it with
  `PATCH /api/v1/admin/orgs/[id]` `{ settings: { quotas } }` (`null` removes
  it). At `multi` that write is refused with a 403
  (`details.reason: shared_settings_install_org_only`) unless it comes from
  the install org or an unbound admin API key, so an org's admins cannot raise
  their own cap. Every caps write is recorded in the admin audit log as
  `org.quotas.update`, with the caps it replaced. The cap holds every paid AI
  call made in the org, not only chat (see the spend gate under Changed).
  `checkBudget()` reports it as `orgCapExceeded` / `org: { limit, spent }`,
  and the agents list's `_budget` carries `orgCapExceeded: true`. A local
  model is never stopped, so a cap of `0` means "no paid calls". With no
  `quotas` set, nothing changes. Exported for forks' billing or plan code:
  `readOrgQuotas()` / `loadOrgQuotas()` / `writeOrgQuotas()` and
  `ORG_QUOTAS_KEY` from `lib/tenancy/org-settings.ts`, and `orgQuotasSchema` /
  `OrgQuotas` from `lib/validations/tenancy.ts`. The spend gate caches each
  org's cap for 30 seconds: code calling `writeOrgQuotas()` directly calls
  `forgetOrgCap(orgId)` from `lib/orchestration/llm/spend-caps.ts` after it
  so its own process enforces the new cap at once. Migration
  `20261013120000_ai_cost_log_org_created_at_index` adds an
  `(orgId, createdAt)` index on `AiCostLog`. Known limits: the budget lock is
  per agent, so two agents in one org can each overrun the org cap by up to
  one turn, and the month-to-date totals are cached for 10 seconds per
  process, so another process's spend is seen within that window. See
  [Costs → Per-org monthly budget cap](./.context/admin/orchestration-costs.md#per-org-monthly-budget-cap).

- **A per-org API request cap** (§110 t-789). `Org.settings.quotas` gains
  `requestsPerMinute` (a whole number, 1–100,000), written exactly as
  `monthlyBudgetUsd` is and under the same install-org-only rule. At `multi`,
  `applyRateLimit` counts every request from a caller acting for an org
  against that org's cap, in a second counter that
  runs after the matched per-caller rule; both must pass. The org is the one
  the guard will enter (a fork's tenant resolver's answer, else the session's
  `activeOrgId`) or the org column of the API or MCP key row, and a user, or a
  user key's owner, is counted only while an active member of it. The
  `x-sunrise-org` header is never used to choose it. Embed-widget traffic,
  `/api/v1/admin/**`, `/api/v1/orgs` and `/api/v1/orgs/switch` are not
  counted. A user API key on a session-keyed route counts against its org. Nothing changes at `single`, or for an
  org with no `requestsPerMinute`. Each org's cap is cached for 30 seconds:
  code calling `writeOrgQuotas()` directly calls `forgetOrgRequestCap(orgId)`
  from `lib/security/org-request-cap.ts` after it. Known limits: another
  instance can enforce an old cap for up to 30 seconds, and each instance
  counts separately, as the section tiers do. `'org'` is deliberately **not**
  a built-in rate-limit key, so a fork that registered its own `'org'`
  resolver from the old recipe still boots. See
  [Rate limiting → Per-org request cap](./.context/security/rate-limiting.md#per-org-request-cap).
- **`GET /api/v1/admin/orchestration/costs/orgs`** (§110 t-790). Each org's
  AI spend, call count and tokens for one UTC calendar month (`period=YYYY-MM`,
  defaulting to the current one; `orgId` narrows it to one org), beside its
  `quotas.monthlyBudgetUsd` and the share of it spent, plus a `detached` bucket
  for rows with no org. The usage data a fork's plans and invoices are built
  from, via `getOrgUsage()` in `lib/orchestration/llm/cost-reports.ts`. At
  `multi` only the install org or an unbound admin API key may call it (403,
  `details.reason: shared_settings_install_org_only`, for anyone else), since
  the answer is every tenant's spend. At `single` it returns one install-org
  row. The costs page shows it as a per-org table when there is more than one
  org, and the org detail page shows the org's month-to-date spend against its
  cap. See
  [Costs → Per-org usage](./.context/admin/orchestration-costs.md#per-org-usage).

- **Separate input and output prices on Model Matrix rows** (t-774).
  `AiProviderModel` gains nullable `inputCostPerMillionTokens` and
  `outputCostPerMillionTokens` (migration
  `20261014120000_provider_model_split_prices`). On a chat or reasoning row
  (`hasSplitPricing`) `dbModelToModelInfo` uses the pair when set and falls
  back to the blended `costPerMillionTokens` otherwise; an embedding row keeps
  its single rate whatever split it carries, and a row with no rate is
  `pricingUnknown`. The pricing rules shared by every writer are in
  `lib/validations/model-pricing.ts`. The blended column stays: an
  embedding model has one rate, and a row without the split still uses it.
  Written by the admin create, PATCH and bulk routes, the provider-model form
  (a new Chat Pricing section), the seed, and the provider-model audit (below).
  Every writer takes them as a pair: setting exactly one is refused, including
  a PATCH that would leave the saved row with one, and migration
  `20261014130000_provider_model_price_pair` adds a CHECK constraint
  (`ai_provider_model_price_pair`, drift probe A10) so the database refuses it
  too. A fork writing these columns directly must write both or neither. The
  discover-models dialog now saves a chat model's prices from the provider's
  catalogue when it has both. A positive price from the
  built-in list or OpenRouter still wins over a matrix row for the same
  provider (t-769), so this prices matrix-only models exactly; it is not a new
  override for known ones.
- **The provider-model audit proposes input and output prices** (t-774).
  `apply_audit_changes` gains both fields in `AUDITABLE_FIELDS`, and
  `add_provider_models` accepts them on a new model. A price must be backed by
  a `web_search`, `knowledge_base` or `external_call` source with a reference
  (the `audit-proposals` schema rejects `training_knowledge` alone), be 0–10,000
  per 1M tokens, and come as a pair. On approval the pair applies together or
  not at all, drift-checked and written in one transaction; a new model whose
  prices are half-set or invalid is created without them, and the result says
  why. The
  `provider-model-auditor` agent's instructions and the audit template's
  prompts and approval screen are updated; the next seed publishes a new
  version of the system audit workflow.
- **A shared mode for the erasure locks** (t-841). `lockSubjects()` and
  `findErasedSubjects()` in `lib/privacy/erased-subjects.ts` take an optional
  `{ shared: true }`: the lock then excludes an erasure, which takes it
  exclusively, but not other shared holders. Core's workflow notification step
  and approval pause use it, so two sends to one address do not queue on each
  other. Without the option the lock is exclusive, as before. `sendEmail()`
  (`lib/email/send.ts`) takes an optional `signal` and `idempotencyKey`, passed
  to Resend.
- **`CI_TEST_TIMEOUT_MINUTES` — a repo variable capping the CI test jobs**
  (t-867, #843). `test-full` (each shard) now stops after 30 minutes and
  `test-changed`, which can run the whole suite unsharded, after 60, instead of
  GitHub's six hours. A vitest worker can deadlock before any test starts, for
  example on an import cycle closed through a `vi.mock` async factory, and no
  vitest timeout catches that. A timed-out job reports `cancelled`, which
  `ci-status` already fails. **Forks:** if your suite is slow enough to hit
  these while passing, raise them with
  `gh variable set CI_TEST_TIMEOUT_MINUTES --body 90`, which sets both jobs.
  See `.context/architecture/ci.md` Knob 5.
- **`CI_NEXT_CACHE_MAX_MB` — a repo variable bounding the CI Next.js build
  cache** (t-868, #856). The Build job's `.next/cache` grew with every build
  until the lockfile changed. A new step before `npm run build` discards the
  restored cache when it is over the limit (default 2048MB on disk) and logs
  the size either way, so the build starts cold and saves a fresh one.
  **Forks:** a fresh Sunrise cache is 674MB on disk; if yours is already near
  2048MB, raise the limit with `gh variable set CI_NEXT_CACHE_MAX_MB --body
  4096`, or every build will start cold. See `.context/architecture/ci.md`
  Knob 6.

### Changed

- **`npm run check:router-mocks`: `/pre-pr` step 4m is a tested script, and
  `npm run validate` and CI now run it** (#936, t-863). The old 4m was a Python
  block inside `pre-pr.md` that matched text. In a fork it reported CLEAN over
  16 complete router literals and 17 casts: it could not count a shorthand member
  (`{ push, refresh }`), could not find a literal whose `prefetch` was shorthand,
  and only grepped for `as unknown as ReturnType<typeof useRouter>`, while every
  real offender wrote `ReturnType<typeof vi.fn>`. The rules now live in
  `scripts/ci/router-mocks.ts` (`scanRouterMocks`) and parse with the TypeScript
  compiler. The cast rule fires when the thing cast is `useRouter`, when the
  target type names the router (including `AppRouterInstance` and `MockRouter`),
  and when a cast value is handed to a mocked `useRouter`. Sunrise's own suite
  is clean. **A fork's `validate` may now fail** where the old check passed:
  build those routers with `createMockRouter()`. A file that mocks only
  `next/router` is skipped, and a genuine false positive takes
  `// router-mocks-ignore: <why>` on the line above, reason required.

- **`RouteErrorBoundary` takes `retry`, not `reset`** (t-861). Next's
  `reset()` re-renders the segment without re-fetching it, so "Try again"
  after a failed server-side load failed again the same way. Every Sunrise
  boundary now passes Next 16.3's `retry()`, which re-fetches first.
  **Forks:** an `error.tsx` that renders `RouteErrorBoundary` must rename the
  prop it receives and passes from `reset` to `retry`; the type-check flags
  each one.

- **`npm run type-check` runs under the same heap cap as `npm run lint`**
  (t-855, #693). It goes through `scripts/run-capped.mjs`, so `NODE_HEAP_MB`
  now applies to it. It was left out on a 1.64-1.75 GiB peak, but that was a
  warm run; cold, base Sunrise peaks at 2.74 GiB and a ~1.9x fork aborted at
  4.40 GB, taking `validate` down before lint ran. CI is unchanged: the
  workflow's `NODE_OPTIONS` still wins. The wrapper also no longer hands out
  more than was asked for under an inherited cap (t-856, #711). **Forks:** if
  your own scripts call `tsc` directly, they do not get the cap.

- **An `initApp*` registration seam that returns a promise is refused, as if
  it had thrown** (t-851, #739). `createAppInitGate` used to log and report
  `'ok'`, so an async `initAppAuthorizationPolicy` that rejected left the
  install on the default policy instead of safe mode, and an async
  `initAppSubjectSources` never made `exportUserData()` refuse. The gate now
  rolls the registry back, settles `'failed'` and runs `onFailure`.
  **Forks:** an async seam that happened to work is now disabled at its first
  read, with a log line saying it must be synchronous. Drop the `async` and do
  the async work elsewhere. `initApp` in `lib/app/bootstrap.ts` is the boot
  hook and may stay async. See `.context/architecture/fork-init-seams.md`.
- **The global settings refuse keeping executions for ever while cost logs
  expire** (t-852, #839). `PATCH /api/v1/admin/orchestration/settings`, its
  schema and the settings form used to skip the retention pair check when
  either side was `null`, so `executionRetentionDays: null` with a finite
  `costLogRetentionDays` was accepted, and the cost breakdown emptied out under
  executions still on file. They now answer 400 for it, the same rule the org
  route already applied. Cost logs kept for ever (`null`) still pass against any
  execution window, and a PATCH that names neither window is not checked, so a
  pair saved under the old rule does not block unrelated saves. **Forks:** a client that sets one window alone may now be
  refused against the stored other half; set `costLogRetentionDays: null` too,
  or give executions a finite window.
- **The site follows the device's light or dark setting until a visitor picks
  one** (t-853, #756). The root layout's no-flash script and `ThemeProvider`
  used to save the device setting to `localStorage` on the first page load, as
  though the visitor had chosen it, so a device that later switched was never
  followed. Now only `setTheme` writes the stored theme, and with nothing
  stored the provider follows `prefers-color-scheme` changes. Both resolve
  through `lib/theme.ts`. Visitors who already have a stored value keep it, so
  the change shows for new visitors only.
- **A copy read before an erasure can no longer write the person back**
  (t-805). The settings PATCH (escalation list), the workflow draft save,
  publish and rollback, `createInitialVersion`, webhook subscription create
  and update, and schedule create and update now answer 400 (a
  `ValidationError` naming the field) when what they would write names an
  erased person: an approver id with an erasure receipt, or an address whose
  receipt says erasure matched it as verified — unless a live, verified
  account holds that address again. The backup importer and `rollback` (whose
  source snapshot cannot be edited) strip such recipients instead, with a
  warning or an `erasedRecipientsRemoved` audit flag. Each writer's
  transaction runs with `WRITER_TRANSACTION_OPTIONS` (70 s) so one queued
  behind an erasure is refused rather than timed out, and a new index on
  `DataErasureReceipt.subjectEmailHash` (migration
  `20261017160000_erasure_receipt_email_hash_index`) serves the lookup. In a
  workflow draft or version an erased approver id is stripped rather than
  refused, since the builder cannot show an id whose account is gone; an
  erased address is still refused. Erasure and each writer share a
  transaction-scoped advisory lock per address and user id, so neither can
  slip between the other's read and write. New `refuseErasedSubjects()`,
  `findErasedSubjects()`, `lockSubjects()` and `subjectEmailHash()` in
  `lib/privacy/erased-subjects.ts`, and `definitionRecipients()` in
  `lib/privacy/config-recipients.ts`. `DataErasureReceipt.metadata` now
  records `addressVerified`. **Forks:** a writer of your own that stores an
  address or user id it notifies should call `refuseErasedSubjects()` inside
  its write transaction.
- **A webhook subscription outlives the admin who created it** (t-782).
  `AiWebhookSubscription.createdBy` is now nullable with `onDelete: SetNull`
  (it was `Cascade`), so erasing an admin no longer stops the integrations they
  set up. Migration `20261017150000_webhook_subscription_outlives_creator`. A
  subscription with no creator is an ownerless row: a new kind,
  `'webhookSubscription'`, joins `UNATTRIBUTED_READ_KINDS` /
  `UnattributedReads`, and the default policy lets platform admins see, edit,
  test, switch off and delete it. Every webhook route scopes through the new
  `webhookSubscriptionVisibilityWhere()` /
  `webhookSubscriptionAccessBasis()` (`lib/orchestration/access/`), and a
  delivery's visibility nests its subscription's. The list and detail
  responses gain `createdBy` (null once erased), and the list marks such a row
  **Creator erased**. Erasure step 7 now also clears the subject's own email
  subscription that emails them, verified or not. **Forks:** a policy that answers the
  ownerless kinds one by one should answer `webhookSubscription`; one that
  wants an org's admins to inherit a departed colleague's integrations widens
  it there. Code reading `createdBy` as a string must allow null.
- **At `TENANCY_MODE=multi`, a user with no org membership is no longer
  healed into the install org at sign-in** (t-836). The install org is the
  vendor's own, and a customer org's invitee whose signup failed could land
  there. `activeOrgForSession()` now returns `{ orgId: null, healed: false }`
  for a memberless user at `multi` and writes nothing. The guard refuses them,
  and a platform admin adds them through `POST /api/v1/orgs/[id]/members`.
  This also covers an uninvited signup whose membership write failed, and a
  member left with no org by an org erasure. **A fork calling
  `activeOrgForSession()` must handle a `null` org.** `single` is unchanged.
  An invited signup whose recorded decision is lost now lands in the org that
  invited them (plus the install floor at `single`) rather than only in the
  install org, and `undecidedMembershipsForNewUser()` now answers in both
  modes and never returns `null`.
- **`POST /api/v1/users/invite` refuses an `orgRole` for the install org**
  (t-831, #871). It answers 400 `VALIDATION_ERROR` when `orgRole` is sent
  without an `orgId`, or with `orgId: 'install'`. An install-org role
  follows the platform `role`, as the members screen already enforces.
  `membershipForNewUser` ignores such an `orgRole` on an invitation that is
  already pending, and a resend drops it. An `orgRole` for any other org is
  unchanged.
- **`eraseUser()` redacts a person's delivery payloads before its
  transaction** (t-806; owner ruling 2026-10-15). Once its callers' checks
  have passed, it redacts every webhook and event-hook delivery naming the
  person in committed 5,000-row chunks (`preRedactSubjectFromDeliveries` in
  `lib/privacy/delivery-payloads.ts`), then runs the transaction, whose own
  pass writes only rows that still need it. A heavy history used to time the
  60 s transaction out (around 600,000 rows), and an erasure that times out
  erases nothing. **What changes for a caller:** if the transaction fails after
  that step, the person's delivery payloads are already anonymised and their
  retries stopped while the account still exists; a retried erasure completes
  the rest. Run your own refusal checks before calling `eraseUser()`, as the
  core routes do. The delivery payload GIN indexes now carry
  `fastupdate = off` (migration `20261015160000_delivery_payload_gin_no_fastupdate`,
  probed by `db:drift-check` as A11 and A12), so the transaction's match does
  not slow down until a vacuum.
- **Email delivery sends are bounded at 15 s** (t-808). `DISPATCH_TIMEOUT_MS`
  in `lib/orchestration/webhooks/not-retried.ts` holds every channel's send
  timeout, and a test keeps each below the retry claim lease. An email send
  that times out fails as retriable. **Forks:** a delivery channel you add
  needs an entry there.
- **An org admin now runs their own org's sections of the admin console**
  (§111 t-811). At `multi`, an org OWNER/ADMIN reaches agents, workflows,
  triggers, knowledge, conversations, evaluations (with datasets and runs),
  experiments, event subscriptions, MCP keys and approvals. That covers their
  pages, their nav items, and every API route those pages call, all listed in
  `ORG_TIER_ADMIN_PAGES` / `ORG_TIER_ADMIN_ROUTES`, plus one execution's
  detail page, which the approval queue and a workflow run link to. They also
  read the capability, agent-profile, provider, provider-model,
  embedding-model, grader and tag lists, but cannot write any of them. Their
  provider list omits `baseUrl`, `apiKeyEnvVar` and `metadata`, the
  usage counts on those lists cover their own org only (another tenant's
  usage is a platform admin's delete check), and a
  `rateLimitOverride` they set on an MCP key may lower the server's limit but
  not raise it (`400` above it). Each opened route now declares an
  `ownership`. New `actsForPlatform()` in `lib/tenancy/context.ts` answers
  whether the call stack acts for the platform; `canChangeSharedSettings` now
  delegates to it. The provider test routes (`providers/[id]/test`,
  `test-model`) refuse an org admin a provider their org is not approved for
  (`error: 'provider_not_approved'`) and run their probe in that org. New
  `administersPlatform()` in `lib/auth/admin-viewer.ts` tells a platform admin
  from an org admin inside an org-tier route. Platform admins, and every
  install at `single`, see no change. **Forks:** a route of yours that one of
  these pages calls stays platform-only until you declare it `tier: 'org'`.
  An org admin reaches the MCP keys page from the MCP landing (t-812). See [Authorization → Admin tiers](./.context/auth/authorization.md#admin-tiers).

- **An org admin now sees their org's half of the mixed admin pages**
  (§111 t-812). The orchestration dashboard, costs, analytics, the
  executions list and the MCP landing join `ORG_TIER_ADMIN_PAGES`, and their
  nav items are `tier: 'org'`. An org OWNER/ADMIN sees their org's figures
  there and no platform-ops panel: no setup wizard or quarantines, no per-org
  usage or budget-settings link, no live-engine cards, lease inspector or
  force-fail, and only the API Keys card on the MCP landing. The routes behind
  their half are now org-tier: `costs`, `costs/summary`, `costs/alerts`,
  `models`, `observability/dashboard-stats` and the five `analytics/*`
  routes. Two answer an org admin differently: `costs/alerts` returns
  `globalCap.cap` as `null` (as `spent` already was outside the install org),
  and `models?refresh=true` returns `403`. `/admin` now sends an org admin to
  `/admin/orchestration`; the overview stays platform-only. New
  `adminPageViewerTier()` in `lib/auth/admin-page-viewer.ts` tells a page
  which viewer it is rendering for; `CostsView`, `ExecutionsListView` and
  `McpDashboard` take an optional `viewerTier`, and `ExecutionsTable` an
  optional `engineControls`, each defaulting to the platform's view.
  **Forks:** a page you add that pairs a platform panel with org data should
  ask `adminPageViewerTier()` before you list it in the roster.

- **A platform agent's `defaultBinding` is now asked on every maintenance
  pass, and its answer moves the agent** (t-798). `PlatformAgentDefinition
  .defaultBinding` used to be asked only when an instance was created, or
  while its provider and model were empty. Now the `platformAgents` job asks
  it every 15 minutes for each org whose agent's binding is the platform's,
  and moves the agent whenever the answer changes; `null` moves it to
  inherit. A fork that implements one should make it deterministic, with a
  total order and no locale-dependent comparison, or the agent will move
  back and forth between passes. It should also be cheap, and should throw
  when it cannot answer rather than return `null`, which would move the agent
  to inherit until the next pass. Core's eligibility and credential seams
  still fail closed to "nothing eligible", so a fork resolver that is down
  during a pass does move the clean-up agent to inherit for that pass
  (t-819).
- **The admin layout and the maintenance bypass ask the policy with the
  guards' verified org facts** (§111 t-810). Both used to pass `orgId` straight
  from the session's active org, with no `orgRole`. They now share
  `sessionPrincipal()` (`lib/auth/session-principal.ts`), which enters the org
  as `withAdminAuth` does (`enterSessionOrg`, resolver header first) and passes
  `orgId` and `orgRole` from that entry. Where a guard refuses a session whose
  entry is refused, these two ask with no org facts instead, so a platform
  admin can still reach the console to switch org. Under Sunrise's default
  policy nothing changes for a platform admin. **Forks:** a `canAdminister`
  that reads `viewer.orgRole` now gets it at the layout and the bypass too, so
  an org admin your policy admits now reaches the page shells, where before the
  layout sent them away.
- **`handleAPIError` answers `VALIDATION_ERROR`, not `EMAIL_TAKEN`, for a
  unique violation on any constraint but the user email** (t-796). It
  answered every P2002 with `EMAIL_TAKEN` and "Field already exists", which
  clients render as "This email address is already registered", for a slug
  clash too. The status stays `400`; the message is "A record with that value
  already exists", with no `details`. A duplicate email
  (`user_email_key`) still answers `400 EMAIL_TAKEN`, now with
  `details.field: 'email'`.
- **Four events name the person whose conversation or run they report**
  (t-792). `chat_budget_exceeded_per_turn` carries `userId` (`null` plus
  `embedVisitorId` for an embed visitor); `workflow_budget_exceeded` carries
  the run owner's `userId` (`null` for a system-owned run); the force-fail `workflow.failed` and `execution.force_failed`
  hooks carry it beside `actorUserId`, the admin. Additive for receivers.
  Erasure and subject access now find these deliveries after the
  conversation or run is deleted; rows written before this change still
  name the person only through it.
- **`escalationConfigSchema` reads an empty `emailAddresses` list**
  (t-791); `escalationConfigWriteSchema` still requires one address. Erasing
  the list's only recipient leaves it empty with the webhook kept, and a value
  the read schema rejected would vanish from the settings API and form. The
  settings form now refuses to save escalation as enabled with no address
  rather than saving `null`, which would have dropped the webhook; untick
  **Enable escalation notifications** to turn it off. A fork reading
  `parseEscalationConfig()` may now see `emailAddresses: []`.
- **`runAcrossOwners` logs once per reason per request, and only when it
  crossed something** (§115 t-801) — the first read inside it the owner layer
  would have checked, for a narrowed caller — not on every entry; and core declares its own crossings with it: the subject-data
  export when an admin exports someone else (`exportUserData`), the org export
  (`exportOrgData`), and `resumeApprovedExecution`, which runs the execution's
  owner's workflow rather than reading narrowed to whoever approved it. A
  `decidedBy: 'policy'` route whose personal reads the owner layer checked is
  no longer reported as an ownership gap for not reading
  `session.subjectFilter`, unless it also read a personal model the layer does
  not check yet.
- **The org and global monthly budget caps hold every paid AI call, not only
  chat** (§110 t-788). Only the streaming chat handler checked them, so
  workflow steps, the orchestrator, evaluations, judges, knowledge ingestion
  and scheduled or webhook runs kept spending after a cap was reached. The
  provider manager now runs a spend gate (`assertWithinSpendCaps` in
  `lib/orchestration/llm/spend-caps.ts`) before every vendor call, beside the
  eligibility gate. A refused call throws `SpendCapExceededError`, a
  `ProviderError` with code `org_budget_exceeded` or `global_budget_exceeded`.
  The codes are request faults (`isRequestFault`): not retried, and no circuit
  breaker failure. Local providers are never refused, so provider selection
  passes over a refused paid candidate to a local fallback:
  `getProviderWithFallbacks` does, and so does chat's mid-stream failover.
  When no candidate is left, `getProviderWithFallbacks` throws the cap's
  `SpendCapExceededError` instead of the retriable `all_providers_exhausted`.
  `spendCapRefusal()` answers without throwing. A chat agent whose primary is
  local now answers on it after a cap, its own included, is reached. The turn
  runs inside `withPaidCallHold`, and the gate refuses every paid call that
  turn makes (a fallback, embeddings, the summarizer, tools), so `budget_exceeded`
  is now a spend-cap code and a request fault too. An install with a global
  cap set will see non-chat work stop at that cap where it used to carry on.

- **Chat turns stopped by the org or global budget get their own error
  codes** (§110 t-788). The streaming handler emitted `budget_exceeded`, with
  "This agent has reached its monthly budget", for every cap. It now emits
  `org_budget_exceeded` or `global_budget_exceeded` when one of those caps
  stopped the turn. `budget_exceeded` now means the agent's own cap only. A
  client that matched `budget_exceeded` to catch every budget stop must also
  match the two new codes. The `budget_exceeded` webhook still fires for all
  three, including a turn the provider gate stops part way, and gains a
  `cap: 'agent' | 'org' | 'global'` field. The message for each is the error
  registry's message and action for the code, so the agent's no longer names
  its limit (it read "…its monthly budget of $10.00").

- **`GET /api/v1/admin/orchestration/costs/alerts` returns `globalCap.spent`
  only to the install org** (§110 t-788). The global total sums every org's
  spend, so at `multi` an admin in a customer org gets `spent: null`, with
  `cap` and `exceeded` as before. `GlobalCapStatus.spent` in
  `lib/orchestration/llm/cost-reports.ts` is now `number | null`.

- **Backup export and import run in one named org, and the shared part moves
  only for the install org** (§109 t-738). Both
  `POST /api/v1/admin/orchestration/backup/export` and `…/import` take
  `?orgId=` (defaulting to the active org; an unbound admin API key must name
  one at `multi`; an import naming a suspended org gets 409) and
  `?shared=true|false`. The shared part is capabilities, knowledge tags and
  the `global` orchestration settings. It is exported or written only when the
  caller is in the install org, or is an unbound admin key. A caller in a
  customer org that asks is refused with 403, `details.reason:
  shared_settings_install_org_only`. Left unset, `shared` defaults to included
  at `single`, so single-tenant backups are unchanged, and to left out at
  `multi`. On import, a skipped shared part is reported in a warning and in a
  new `ImportResult.sharedSkipped`. The import route no longer declares
  `writesSharedSettings`, so a customer org can now restore its own agents and
  workflows; it was refused outright under t-751. A workflow whose slug
  another org holds is imported under a free slug with a warning, instead of
  failing the whole import. The renamed row is marked
  `metadata.importedFromSlug`, so a repeat import updates it rather than
  adding a copy. The audit entries' `entityId` is now the target org instead
  of `'full'`. Tag grants also resolve against existing tags.
  `exportOrchestrationConfig(scope)` and `importOrchestrationConfig(raw,
  userId, scope)` now take a `BackupScope` from the new `resolveBackupScope()`
  in `lib/orchestration/backup/scope.ts`. The bundle format is unchanged
  (`schemaVersion: 3`); a bundle without the shared part carries those fields
  empty.
- **A webhook or event-hook delivery records where it was sent, and outlives
  the subscription or hook that sent it** (§109 t-739). `AiWebhookDelivery` and
  `AiEventHookDelivery` gain `destination` (the URL's origin only, so it holds
  no URL secret, or the email address, normalised), `destinationFingerprint` (a
  keyed HMAC of the full destination; `fingerprintDestination()` in
  `lib/orchestration/webhooks/destination.ts` checks a URL against it) and
  `previousDestinations` (the earlier ones, when a retry followed an edited
  URL). Their parent FK, `subscriptionId` / `hookId`, is now **nullable** with
  `ON DELETE SET NULL`: deleting a subscription or hook, or erasing the admin
  who created a subscription, keeps its deliveries. Code that reads
  `delivery.subscription` or `delivery.hook` must handle null. A retry of such a
  delivery is refused with `409` on both retry routes (the hook route used to
  answer `404` for a delivery it could not retry), and a retry the maintenance
  tick abandons keeps its last real error with `(not retried: …)` appended. The
  webhook DLQ routes show such a delivery to the admins the authorization
  policy permits an unattributed read (platform admins by default), and
  retention prunes it by age as before. A delivery emailed to a person is
  theirs to see and to have erased: the subject-access export gains a
  `webhookDeliveries` section (when, which event, the outcome, and their
  own address — never another inbox a re-pointed row also names), and
  `eraseUser()` redacts the address on every such delivery to `[erased]` and
  stops any of them still retrying — both for a verified address only, matched
  exactly on the normalised form. `GET /webhooks/dlq` no longer returns the
  subscription's `url` (which can carry a credential), and the
  `webhook_delivery.delete` audit entry names the delivery's origin rather than
  the subscription's full URL, and no email address.
  **Migrations** `20261008120000_delivery_destination` and
  `20261011120000_delivery_destination_index` (two indexes on
  `ai_webhook_delivery`, built without `CONCURRENTLY`, so apply off-peak on a
  large install); then run
  `npm run db:seed` so the `022-delivery-destinations` unit fills existing rows
  from their current subscription or hook (the best available value, not a
  record). Rows whose parent is deleted before it runs stay unrecorded.
- **At `TENANCY_MODE=multi`, an org's stored files live under `orgs/{orgId}/`,
  and agent uploads are private by default** (§109 t-736). The
  `upload_to_storage` capability writes `orgs/{orgId}/{keyPrefix}{uuid}.{ext}`
  (the org prefix wraps a binding's own `keyPrefix`), through
  `getStorageClient({ orgId })`, a new optional argument that returns the
  provider wrapped to refuse any key outside that org on upload, read, delete,
  prefix delete and signing (`lib/storage/org-scoped.ts`). A binding that sets
  **neither `public` nor `signedUrlTtlSeconds`** now uploads privately and
  returns a signed URL valid for 24 hours; set `public: true` to keep a public
  link. On Vercel Blob, which cannot sign, such a binding is refused with
  `signed_url_not_supported` until it opts into public; **on S3, set
  `S3_OBJECTS_PRIVATE_BY_DEFAULT=true`** (bucket blocks public access) or
  `S3_USE_ACL=true`, or such a binding is refused with
  `private_objects_not_supported`. A dispatch with no org
  in its tenant context is refused with `no_org_context`. `orgs/` is now a
  reserved root: **`getStorageClient()` without `orgId` now refuses any key
  under `orgs/`** (in any letter case), so an org's files are reachable only
  through that org's client, and at `single` a binding whose `keyPrefix`
  starts with it is refused with `invalid_binding`. **`getStorageClient()`
  therefore returns a guarded wrapper, not the provider instance**: it exposes
  the `StorageProvider` interface only, so a fork that reached a provider's own
  extra methods through it must keep its own reference to the provider.
  **`validateStorageKey()` now rejects `.` and empty path segments** (a
  trailing `/` on a prefix is fine; a full blob URL is judged by its path):
  the local provider resolves keys as paths, so `./orgs/b/x` reached another
  org's directory. Local storage access
  tokens gain an optional `org` claim: `generateStorageAccessToken()` and
  `buildStorageAccessUrl()` take `{ orgId }`, refuse an org-owned key signed
  for any other org (or for none), and the read route answers `403
  TOKEN_ORG_MISMATCH` when the claim does not match the key, or `403
  ORG_UNAVAILABLE` once the claimed org is erased or suspended. `StorageProvider.getSignedUrl`
  gains an optional third `options` argument (`SignedUrlOptions`); a fork's
  custom provider that ignores it still compiles, but one that mints
  local-style tokens must forward it, or signing an org key fails. `eraseOrg()`
  deletes the org's prefix after its transaction commits, best-effort, and
  reports `storageSwept` (also on `DELETE /api/v1/admin/orgs/[id]`);
  `sweepErasedOrgStorage(orgId)` re-runs that sweep for an org already erased. **Unchanged at `single`**: no prefix, and
  the public default stays. Avatars and files uploaded before this stay where
  they are, and org erasure does not reach the older ones. See
  `.context/storage/tenancy.md`.

- **Recorded costs change for models only the Model Matrix prices**
  (t-774). Once a matrix row has split prices, its chat turns are recorded at
  the input and output rates instead of the blended `(input + output) / 2`
  for both, so an input-heavy turn (long prompt, short reply) records about
  half what it did. The seed now carries split prices for its hosted chat
  rows, so seed-managed rows change on the next seed; rows an admin has edited
  keep the blended rate until their prices are set. Models in the built-in
  price list are unaffected.

### Deprecated

- **`EraseUserParams.userEmail`** (t-797). Ignored: the erasure receipt now
  hashes the address stored on the user row, read inside the erasure
  transaction, rather than the caller's copy, which a session cached across an
  email change could hold stale. The parameter is optional and still accepted
  so existing callers compile; stop passing it. It will be removed at the next
  MAJOR.

### Fixed

- **A running workflow no longer writes a person erased while it runs back
  into its run** (t-843). The engine's checkpoint, approval pause and final
  write each run in a transaction that, after the write, checks for erasure
  receipts since the run started and takes whoever the run names among them
  out of `executionTrace`, `inputData`, `outputData` and `errorMessage`, and
  out of the step outputs later steps read. `eraseUser()` also makes one more
  pass over recently written runs after it commits. New exports:
  `findErasedSinceRunStarted()` and `redactSubjectFromRunsSince()` in
  `lib/privacy/run-recipients.ts`, and `matchErasedSubjects()` in
  `lib/privacy/erased-subjects.ts` (`findErasedSubjects()` without the locks).
  Each run write now opens a transaction, about 2 ms more per step on a local
  Postgres. See `.context/privacy/data-erasure.md` → "And what it writes back".
- **Operators can set how long failed webhook deliveries are kept** (t-884,
  #838). `webhookDlqRetentionDays` on `AiOrchestrationSettings` was read by
  the retention prune but nothing could write it globally, so dead-lettered
  deliveries were always pruned on the webhook window. `PATCH
  /api/v1/admin/orchestration/settings` now accepts it (a positive integer up
  to 365, or `null` to use `webhookRetentionDays`), `GET` and
  `OrchestrationSettings` return it, the Settings → Retention card has a
  "Failed webhook retention" field, and backup export / import carry it,
  held to the same 1–365 bound. Restoring a backup made before this leaves
  the current value as it is.
- **The API response helpers no longer invite a `public` `Cache-Control`
  override** (t-881, #751). The `successResponse()` docblock and
  `.context/api/headers.md` said a route could replace `private, no-cache`
  with a `public` directive. That was never safe: `checkConditional()` sends
  the default on its 304, so the first revalidation reverts it, and the proxy
  can attach the per-visitor cookie to a first visit's API response, which a
  shared cache would then replay to other visitors. The docs now say a
  `public` directive or `s-maxage` is unsupported, and that a route may only
  tighten the default. No code changed. **Forks:** if one of your routes sets
  a `public` directive on an API response, remove it, or serve that data from
  a page or a static asset.
- **An agent export that includes built-in agents imports again** (t-879,
  #721). `POST /api/v1/admin/orchestration/agents/export` now leaves out
  system agents (`isSystem: true`), as the backup export already does. Before,
  a built-in agent's empty `provider`/`model` made the whole bundle fail
  import validation. The import would have skipped those agents anyway. A
  selection of only built-in agents now returns `400`, and a mixed one reports
  how many it left out in a new `X-Skipped-System-Agents` response header,
  which the agents table shows. **Forks:** an export
  file made before this change that contains a built-in agent still fails to
  import; delete that agent's entry from the file and import again.
- **Dialogs, menus, popovers, selects and tooltips animate again** (t-875,
  #682). The `components/ui/` overlays use `animate-in`, `fade-in-0`,
  `zoom-in-95` and `slide-in-from-*` classes, but the library that defines
  them was never installed, so every overlay appeared and vanished instantly.
  `tw-animate-css` is now a dev dependency, imported from `app/globals.css`;
  no component changed. **Forks:** your overlays will start animating after
  this merge. If you had worked around the missing animations, or want them
  off, remove the classes from your copies or override them.
- **Correction to v0.11.2's coverage note: the widening covers `.js`, `.jsx`,
  `.cjs` and `.mjs`, not only `.mjs`** (t-870, #698). Item 3 of the v0.11.2
  notes and its `### Fixed` bullet said `.mjs` files had joined the per-file 80%
  coverage floor. The scoped runner's `coverageTargets` actually admits every
  `[cm]?[jt]sx?` file, so a changed `.js`, `.jsx` or `.cjs` file under a path
  coverage does not exclude is held to the floor too. **Forks:** if you checked
  only your `.mjs` files after taking v0.11.2, check those as well — a design
  prototype's `.jsx` is the case that has already failed a fork's unrelated PR.
  Nothing changed in the runner; the wording was wrong.
- **An experiment can no longer pin a variant to a saved agent version, which
  it could not honour** (t-864, #857). The run path loads only the live agent,
  so pinned variants were scored against the live config and a version A/B
  named a winner between identical setups. `POST
  /api/v1/admin/orchestration/experiments` now answers `400` for any variant
  with `agentVersionId`, and `POST /experiments/:id/run` answers `400` for an
  experiment already stored with one, before writing any run or session.
  Unpinned experiments are unchanged; every variant runs the live agent, and
  the create form and `.context/orchestration/experiments.md` now say so.
  **Forks:** a client that sent `agentVersionId` must drop it.

- **Admin pages say when their data failed to load, instead of showing an
  empty list** (t-861, #518). Every admin page that reads through
  `serverFetch` caught any failure and returned `[]` or `null`, so a 500, a
  timeout or a wrong base URL showed "No users found" against a full
  database, and a detail page's 500 showed as a 404. Five pages logged
  nothing. A page whose main data fails now reaches the admin error boundary,
  whose "Try again" re-fetches; a detail page 404s only on a real 404; a
  dashboard or summary panel that fails shows "Couldn't load …" in its place
  while the rest of the page works. `.env.example` no longer says a local
  reverse proxy never needs `INTERNAL_API_URL`: a local production build
  behind one does.

- **Required text fields reject whitespace-only input instead of saving it
  blank** (t-860, #713). Zod runs a string chain's checks in the order written,
  and 88 schemas called `.trim()` after `.min()`, `.max()` or `.regex()`. So
  `"   "` passed `.min(1)` and was stored as `""`. Sign-up's `name`, the
  contact form, profile and invitation fields, the MCP settings and most
  orchestration admin forms were affected. Every chain now trims first, and
  `tests/unit/lib/validations/trim-order.test.ts` fails on any new chain that
  does not. **Forks:** a request whose required field is only spaces is now a
  `400` with the field's "required" message. A padded value is measured after
  trimming, so a value within `.max()` once trimmed now passes. If the guard
  fails on your own schemas, move `.trim()` to straight after `z.string()`.

- **Approval history shows decisions on scheduled and inbound runs** (t-849,
  #773). `GET /api/v1/admin/orchestration/approvals/history` read only runs the
  caller owned, so every decision on a run nobody owns was missing, including
  the caller's own. It now uses `executionVisibilityWhere`, the executions
  list's rule: on a default install every admin sees decisions on those runs.
  A fork whose authorization policy refuses unattributed reads narrows this
  page too, where before the page ignored the policy. It now scans only runs
  whose trace holds an approval step, so frequent scheduled runs cannot crowd
  decisions out of its 1000-run window. The `known-gap` entry leaves
  `OWNERLESS_SURFACE_EXCEPTIONS`.

- **An evaluation run where no grader scored a single case is now `failed`**
  (t-847, #921). When the subject ran but no grader returned a score (every
  grader or judge threw, as with a judge that has no provider, or skipped), no
  case carried an `errorCode`, so the run ended `completed` with nothing
  scored, and the cost estimator sampled it as a good run. It now ends
  `failed` with `summary.note = 'no_scores_recorded'`, plus `casesFailed` and
  `dominantErrorCode` when some cases also errored. A run where any metric
  scored at least one case still completes, and `all_cases_failed` is
  unchanged.

- **The maintenance tick's background tasks keep running after the route
  responds** (t-844). The route left them as a floating promise, which a
  serverless host can freeze once the `202` is sent, silently stopping
  schedules recovery, retries, the reaper and retention. They now run under
  Next's `after()`, and the route sets `maxDuration = 300` (Vercel's Fluid
  default and the Hobby ceiling) for the sweep and the chain together. `runMaintenanceTick()` returns the chain as `background`;
  a fork calling it from its own request handler must pass that to `after()`.

- **`eraseUser()` reaches schedules and runs that name the person** (t-804).
  A verified address held in a schedule's `inputTemplate` is blanked (the
  step it feeds then fails loudly, as for an emptied `to`; the schedule stays
  enabled) and audited as `workflow_schedule.recipient_erased`. Other
  people's runs — `inputData` and `executionTrace`, including a run paused at
  an approval, whose approvers and notification target the approval routes
  read — lose the person's id and address. New
  `lib/privacy/run-recipients.ts`; runs are redacted in committed pages before
  the erasure transaction (`preRedactSubjectFromRuns()`), as deliveries are,
  so a large run table cannot time it out. `dispatchApprovalNotification` no longer
  logs the target address (`hasChannelTarget` instead).
- **`eraseUser()` no longer times out behind a backup import that names the
  person** (t-840). The importer holds the erasure locks for everyone its
  bundle names for the whole import, up to 130 s (now
  `IMPORT_TRANSACTION_TIMEOUT_MS` in `lib/orchestration/backup/importer.ts`),
  and an erasure that waited for one inside its 60 s transaction failed. The
  erasure transaction now only tries the locks. On a miss it rolls back,
  `eraseUser()` waits outside it, and it runs again. The last of
  `SUBJECT_LOCK_TRIES` (3, exported from `lib/privacy/erase-user.ts`) waits
  inside, as before. New in `lib/privacy/erased-subjects.ts`:
  `tryLockSubjects()`, `waitForSubjectLocks()`, `SubjectLocksBusyError` and
  `SUBJECT_LOCK_WAIT_MS` (150 s per lock). `tryLockSubjects()` returns false
  on a held lock, and a caller must then roll back: the keys it took before
  that one stay held until the transaction ends. An import holding a row the erasure
  needs, rather than the person's lock, can still time it out. **Forks:** an
  erasure queued behind a writer now takes as long as that writer, up to
  150 s per lock waited for, where before it failed at 60 s. A route that calls
  `eraseUser()` on a host with a short request limit may want to run it in the
  background.
- **`LogoutButton` signs out with a full page load, as the account menu
  does** (t-829, #707). It used `router.push()` and `router.refresh()`, which
  keep the Router Cache, so pages rendered for the signed-in user could still
  show after sign-out. Nothing in Sunrise mounts it. A fork that does gets the
  same sign-out as `UserButton`.
- **The user-created seam reports a Google or GitHub invitation acceptance as
  an invitation** (t-828, #688). `viaInvitation` was `false` on every OAuth
  signup, so a fork's `lib/app/user-created.ts` hook could not tell an invited
  colleague from a stranger. It is now `true` on both ways of accepting, as
  the seam's contract already said. `lib/auth/pending-signup.ts` gains
  `setInvitationAccepted()` and `wasInvitationAccepted()`, which carry it
  between the hooks on one request.
- **On a single-tenant install, a user invited into another org is a member
  of the install org too** (t-827, #872). Before, they got only that org's
  membership, so suspending it locked them out of everything. Their
  install-org role follows the platform role the invitation grants. The new
  `membershipsForNewUser()` in `lib/tenancy/membership.ts` decides both
  memberships, and `PendingSignup` gains an optional `installMembership`.
  At `multi` nothing changes: the install org is the vendor's, and a customer
  org's admin must not be able to add people to it. Their first session still
  starts in the invited org. Later sessions follow the existing active-org
  rule, which prefers the install org. Users invited before this release are
  not backfilled.
- **Protected and auth routes match on whole path segments** (t-826, #758).
  An `appProtectedRoutes` entry, and the core `/dashboard`, `/settings` and
  `/profile`, now cover the route itself and the paths beneath it, not every
  path that starts with the same letters. A public `/profiles` or
  `/settings-guide` no longer redirects signed-out visitors to `/login`, and
  the same rule applies to the auth-page and invite-only `/signup` redirects.
  A fork that counted on an entry covering a longer sibling (`/app`
  protecting `/apply`) lists that sibling itself.
- **A `send_notification` step on the webhook channel now POSTs to its
  `webhookUrl` (t-794).** Before, it sent nothing and still reported
  `sent: true`: it broadcast a `workflow_notification` event that no
  subscription could select. Existing workflows with a webhook notification
  step start sending when they take this release. The JSON body is
  `{ text, workflowId, workflowName, executionId, stepId }`, sent through the
  guarded outbound fetch, so the URL's host must be in
  `ORCHESTRATION_ALLOWED_HOSTS` or the step fails. `output` gains `status`
  (the response status). The `workflow_notification` event is no longer
  dispatched.
- **Fourteen orchestration admin routes answer "already exists" only for a
  collision on their own unique constraint** (t-814): agents, agent
  capabilities, workflows (create, update, save as template), capabilities,
  providers, provider models, knowledge tags and agent profiles. Before, any
  unique violation in their writes was reported as a taken slug. A collision
  on any other constraint now reaches the shared handler's `400
  VALIDATION_ERROR`, except a provider model whose provider already has that
  model id, which says so. Creating or re-slugging an org answers a slug
  taken in a race past its pre-check with `409 SLUG_TAKEN`, like the
  pre-check, not `400`.
- **Restoring an agent version saved on inherit succeeds** (t-820). `POST
  …/agents/:id/versions/:versionId/restore` refused any snapshot with an empty
  `provider` or `model` with `400 "Invalid version snapshot data"`. It now
  restores them, putting the agent back on inherit. The PATCH body still
  refuses an empty provider or model.
- **An email-channel webhook delivery that timed out after Resend accepted it
  is not sent again by the automatic retry** (t-822). Each send carries a
  Resend idempotency key. `AiWebhookDelivery` gains `sendGeneration`, bumped
  by a manual retry or DLQ replay so those still send again. The email shows
  the delivery's `createdAt`, not the time of the attempt.

- **The 14 document-cleanup capabilities now seed the schema their classes
  accept** (#646): `prisma/seeds/019-cleanup-capabilities.ts` wrote a
  hand-copied `functionDefinition` that had drifted from every class
  (different tool and parameter descriptions), and the parity test never saw
  it. The seed now takes each definition from the class instance, so the next
  deploy rewrites those rows' `functionDefinition` to the class's. Admin-owned
  `name`, `description`, `rateLimit` and `isActive` are untouched.

- **The clean-up agent's provider follows what the org can reach** (t-798).
  At `TENANCY_MODE=multi` a new org's platform agents are created before it
  has any provider grant, so the clean-up agent started unpinned and ran on
  the default chat model until a registry change triggered a reconcile; a pin
  to a provider later revoked was refused on every call. While the agent's
  provider and model are the platform's (the new `AiAgent.bindingOwner`, see
  Added), the `platformAgents` maintenance job re-picks them every pass and
  moves them when the pick changes: a grant, a revocation (back to inherit if
  nothing qualifies), a provider switched on, a key set, a strong model added.
  `PUT /api/v1/admin/orgs/[id]/providers` also reconciles at once on a policy
  change (`tryReconcilePlatformAgents`, which never fails the grant). A
  provider or model an org admin set is never moved. The pick's ranking now ends on the provider slug, so two providers
  offering one model no longer trade places between passes.
- **Code that handles a particular unique violation recognises it again**
  (t-796). Under Prisma 7's driver adapter a P2002 carries no `meta.target`,
  so every reader of it missed. An inbound trigger replay answered `500`
  instead of `200 { deduped: true }` (no second run was created), agent PATCH
  answered a slug clash with "concurrent change, please retry" (`409`) instead
  of `400`, a knowledge upload that lost a same-content race failed instead of
  returning the winner, and a revision-number collision was not retried.
  Agent PATCH now answers "please retry" only for a version-number race;
  another unique violation goes to the shared handler's `400`. Agent clone
  retries a new slug only on a slug collision, and answers its own `409`
  "Could not generate a unique slug" when every suffix is taken.
  `isUniqueViolationOn(err, UNIQUE_CONSTRAINTS.<name>)` in
  `lib/db/unique-violation.ts` reads the collided index name; a test checks
  each named constraint against the migrations.
- **An erasure's stop on a delivery is no longer undone** (t-793). An attempt
  in flight when the erasure commits writes its outcome only to a row still
  waiting to send, and arms no further retry. The manual retry routes answer
  `409` for a row an erasure stopped, and a DLQ replay skips it; the erasure
  marks every delivery about the person's activity, delivered or exhausted
  ones included, so none of them is sent again. A due retry is claimed before
  it is sent and the claimed row's payload is the one sent, so a stale timer
  no longer double-sends a row an admin retried by hand, the in-process timer
  and the maintenance tick no longer both send one retry, and neither sends a
  copy read before an erasure redacted it. Both retry routes also answer
  `409`, not `404`, for a delivery that exists but changed before the retry
  could reset it.
- **Erasing a person removes them from the escalation list and from workflow
  notification and approval steps** (t-791). Their verified address left
  `escalationConfig.emailAddresses` and `send_notification` steps' `to`, and
  their id `human_approval` steps' `approverUserIds` (and their address an
  approval step's `notificationChannel.target`), so escalations and workflows
  kept emailing, or naming, an erased person. `eraseUser()` now
  removes them in the workflow draft **and every published version** (erasure
  is the one writer allowed to change a version's `snapshot`), audited as
  `settings.escalation_recipient_erased` and `workflow.recipient_erased`. A
  list they leave empty stays empty: a notification step with no recipient
  fails when it runs (its error strategy decides what follows, so a `skip`
  step is skipped) until an admin adds one. Unverified addresses are left
  alone. See
  [Data erasure, step 8](./.context/privacy/data-erasure.md#what-eraseuser-does-beyond-the-cascade).
- **The erasure receipt hashes the stored address** (t-797), not the
  `userEmail` the caller passed, so it cannot name an address the account no
  longer held.
- **Embeddings from Google, Mistral and Cohere models are costed instead of
  recorded as free** (t-775). `calculateEmbeddingCost()` read only its own
  rate table, which covers OpenAI and Voyage, so `text-embedding-004`,
  `mistral-embed` and the Cohere `embed-*-v3.0` models were logged at $0 —
  knowledge ingestion and the query embedding behind every knowledge search
  included — although the Model Matrix prices them. A model missing from the
  table is now priced from the registry; one neither prices is logged with
  `metadata.pricing = 'unknown'`, as chat turns are. Embedding costs for these
  models rise from $0 from this release.
- **Cost estimates no longer call a free model "pricing unknown"** (t-776).
  `GET /workflows/:id/cost-estimate` and the evaluation estimate set
  `pricingKnown: false` for any model whose rate was 0, including local models
  and Model Matrix rows priced at an explicit 0, while runtime records those
  turns as free and priced. `pricingKnown` is now `false` only for a model the
  registry lacks or one whose matrix row has no cost.
- **Bulk agent actions no longer reach deleted agents** (t-795).
  `POST /api/v1/admin/orchestration/agents/bulk` filtered out system agents
  but not ones deleted through `DELETE /agents/:id`, so a deleted agent's id
  in the selection made it active again and gave it a new version. Deleted
  agents are now excluded from every action, and the response gains
  `skipped`: the requested ids the action could not reach (system, deleted,
  or unknown).

- **The global monthly budget cap totals every org's spend again at
  `multi`** (§110 t-788). `checkBudget()` summed month-to-date spend inside
  the acting org's scope, where the `org_isolation` policy hides other orgs'
  rows. So `globalMonthlyBudgetUsd` acted as the same cap applied to each org,
  and the install had no ceiling on its shared provider keys. The total is now
  summed in the system scope, detached `NULL`-org rows included, and the
  agents list and `GET /costs/alerts` read the same figure
  (`getGlobalCapState()` in `lib/orchestration/llm/cost-tracker.ts`). At
  `single` nothing changes.

- **S3 and Vercel Blob `deletePrefix` now delete past the first page**
  (§109 t-736). Both read only the first listing page (1,000 objects on S3),
  so a prefix holding more kept the rest while reporting success; S3 also
  reported success when `DeleteObjects` returned per-key `Errors`. S3 now
  follows the listing to the end, Vercel Blob re-lists until the prefix is
  empty, and an S3 per-key failure returns `{ success: false }`. `eraseUser()`'s avatar sweep and `eraseOrg()`'s org
  sweep both go through it.
- **Erasure reaches what a delivery's event says about a person, and
  colleagues' subscriptions that email them** (t-783, t-786). A webhook or
  event-hook delivery whose payload names the erased person — their id as
  `userId`, `actorUserId` or an approver, or a conversation or workflow run of
  theirs — is redacted, not deleted: an event about their own activity keeps
  only which event it was (agent, workflow, ids, costs) and loses its free
  text and any field a fork added; one about a change they made keeps the
  change and loses only them; one still retrying about their activity stops
  — and a retry timer armed before the erasure no longer undoes that: the
  in-process retry timers for webhook and event-hook deliveries now skip a row
  that has moved on since they were armed, which also holds the stop §109
  t-739 applies to a delivery emailed to an erased person. An attempt already
  in flight when the erasure commits no longer overwrites it either (t-793).
  Another admin's email subscription to the person's verified address has the
  address cleared and is deactivated, with a
  `webhook_subscription.recipient_erased` audit entry that names the
  subscription, never the address. Subject access returns the same deliveries:
  `webhookDeliveries` rows gain `about` (which event, and what it said about
  them — never other people, nor org configuration such as a notification
  step's `webhookUrl`) beside `sentTo`, and a new `eventHookDeliveries` section
  carries event-hook deliveries. A migration adds a GIN index on each delivery
  table's `payload` (not `CONCURRENTLY`; both tables are bounded only once
  `webhookRetentionDays` is set). A fork
  whose own events name a person under another key clears it with a
  `scrubInTransaction` hook; see `.context/privacy/data-erasure.md`.


- **Editing a chat model in the provider-model form no longer unprices it**
  (t-774). The form cleared `costPerMillionTokens` whenever a model without
  the embedding capability was saved, but that column is also a chat model's
  blended price, so every edited chat model went to "pricing unknown" and its
  turns were recorded at $0.

### Security

- **Only a platform admin can change a platform role through
  `PATCH /api/v1/users/[id]`** (t-837). The route wrote the body's `role`
  for whoever passed `withAdminAuth`, so a fork whose `canAdminister` admits
  an org's OWNER/ADMIN let them promote anyone, themselves included, to
  platform `ADMIN`. Changing `role` now needs the caller to be a platform
  admin, whatever the policy said, and is a 403 otherwise. A support session
  counts as not being one. Sending the role the user already has, and
  editing the other fields, are unchanged. Stock Sunrise admits only
  platform admins to the route, so nothing changes there.
- **Only a platform admin can set a platform role through
  `POST /api/v1/users/invite`** (t-833). The route wrote the body's `role`
  for whoever passed `withAdminAuth`, so a fork whose `canAdminister` admits
  an org's OWNER/ADMIN also let them invite someone as a platform `ADMIN`. A
  `role` other than the default now needs the caller to be a platform admin,
  whatever the policy said, and is a 403 otherwise; a support session counts
  as not one. So does re-sending (`?resend=true`) a pending invitation whose
  role is not the default, since a resend rewrites its role and org. Stock Sunrise admits only platform admins to the route, so
  nothing changes there. Inviting at the default role is unchanged.
- **An `admin`-scoped API key stops working when its owner stops being a
  platform admin** (t-830, #746; owner ruling 2026-10-17). Before, demoting
  an admin left their admin keys with the whole admin surface, and on any
  other route they ran with no org scope. `withAdminAuth`, `withAuth` (through
  `enterApiKeyOrg`, which gains the refusal `admin-key-owner-not-admin`) and
  the default policy's platform-admin check now also require the owner's
  current role to be `ADMIN`. Re-promoting the owner restores the keys.
  Demotion does not revoke them. A fork whose own policy reads `viewer.scopes`
  for `admin` should add the same owner check.
- **A URL a customer org chooses can no longer reach the platform's own
  network** (§111 t-811). With the knowledge URL import and webhook
  subscriptions open to org admins, `checkSafeProviderUrl` was not enough:
  it reads the URL's text, so a hostname resolving inside the network
  (`db`, `169.254.169.254.nip.io`, an attacker's A record) passed, and the
  imported page could be read back. At `multi`, a fetch made for a
  non-install org (knowledge URL import, webhook delivery, webhook test, and the allowlisted calls behind `external_call` / `call_external_api`) now
  connects through `withOutboundDispatcher()` (new
  `lib/security/safe-dispatcher.ts`). It refuses the connection if the host
  resolved to any loopback, link-local, private, CGNAT or unique-local
  address, and connects to the address it checked, so DNS rebinding and
  redirect hops are covered too. New `checkSafeAddress()` in
  `lib/security/safe-url.ts` applies the URL rules to a resolved address.
  `checkSafeProviderUrl` now drops a trailing dot before its denylist (`metadata.google.internal.` was let through), and both checks unwrap the IPv4 address inside a NAT64 (`64:ff9b::/96`) or 6to4 (`2002::/16`) address and refuse `0.0.0.0/8` and site-local `fec0::/10`. A refusal names the host, never the address it resolved to, and for a customer org a refused host and one that does not exist read the same, so a webhook test cannot map the internal DNS; a webhook delivery refused this way is terminal rather than retried. For the allowlisted calls, where no URL check runs first, an IP literal the address rules refuse is refused for a customer org before the fetch (a literal is never looked up). The install org, a system scope and `single` installs connect as before; a call stack with no tenant context at `multi` is pinned. Adds `undici` (7.x, the
  major Node 24's `fetch` runs on) as a direct dependency.

- **A customer org's configs can no longer read the platform's env vars**
  (§111 t-811). Opening the agent, workflow and chat routes to org admins let
  them author the configs that name env vars: `${env:NAME}` templates in
  `call_external_api`'s `forcedUrl` / `forcedHeaders` and `external_call`'s
  `url` / `headers`, `auth.secret` / `authSecret`, and the Twilio and WhatsApp
  `*Env` fields. Naming the session secret or a provider key there, then
  calling a host they could read, would have handed them the operator's
  secret. At `multi`, a config acting for a non-install org may now name only
  env vars starting `ORG_<ORG ID>_` (`orgEnvVarPrefix()` in
  `lib/orchestration/env-template.ts`). The check runs where the value is
  read, and before the variable is looked up. A refusal is `invalid_binding`
  on `call_external_api`, new `env_var_not_available` on `external_call`, and
  new HTTP error code `auth_secret_not_available`. The install org, a system
  scope, and `single` installs are unchanged; a call stack with no tenant
  context at `multi` names no env var at all. The binding-save warning lists a
  refused name apart from an unset one (`meta.warnings.unavailableEnvVars`,
  with `envVarPrefix`). **Operators:** a customer org
  binding that names an unprefixed env var stops working at `multi`. Move its
  value to `ORG_<ORG ID>_…` and update the binding. See
  [External calls](./.context/orchestration/external-calls.md).

- **A narrowed caller's read of another member's memory is now refused at the
  query** (§115 t-801). Inside one org, an org OWNER, ADMIN or MEMBER (anyone
  but a platform admin or an `admin` API key) could read another member's
  `AiUserMemory` rows through any library function that forgot to filter by
  owner; nothing below the route checked. Now the data layer refuses it, in
  every environment, with a 404. **Upgrading:** fork code that reads
  `AiUserMemory` for a narrowed caller without filtering on the owner will
  throw. Confine the query with `session.subjectFilter`, or wrap a deliberate
  read across owners in `runAcrossOwners(reason, fn)`.
- **…and of another member's conversation or message** (§115 t-802).
  `AiConversation` and `AiMessage` are enforced: a narrowed caller (an org
  OWNER or ADMIN included) reads only their own threads, ones shared with them
  while the share is live, and ownerless ones where the policy admits it. Core's
  reads are narrowed to match. **Upgrading:** fork code listing or counting
  conversations or messages for a narrowed caller without
  `conversationVisibilityWhere` (or an owner filter) will throw; a message read
  by `conversationId` alone needs `conversation: …` beside it. **Behaviour
  change:** for a narrowed caller, the analytics that quote message text
  (topics, unanswered questions, content gaps, recent negative feedback) now
  draw only on threads that caller could open; the figures stay
  deployment-wide. A platform admin sees what they saw before.
- **…and of another member's workflow runs, evaluations and datasets** (§115
  t-803). `AiWorkflowExecution`, `AiEvaluationSession`, `AiEvaluationLog`,
  `AiDataset`, `AiDatasetCase`, `AiEvaluationRun` and `AiEvaluationCaseResult`
  are enforced: a narrowed caller reads their own, and ownerless runs and
  datasets where the policy admits it. A named approver still approves, rejects
  or cancels a run they cannot otherwise see (`acrossOwnersForApproval` in
  `execution-access.ts`), and every maintenance job now runs across owners, so
  a tick fired from an admin's session is not narrowed to that admin's rows.
  **Upgrading:** fork code listing or counting runs for a narrowed caller
  without `executionVisibilityWhere` (or an owner filter) will throw, as will
  evaluation logs, dataset cases or case results read by their parent's id
  alone (name the parent's owner beside it: `session: { userId }`,
  `dataset: datasetVisibilityWhere(session)`, `run: { userId }`), and an
  `include` of a case result's `datasetCase` (read the cases separately).
  **Behaviour change:** a run whose orphaned dataset another admin has since
  claimed keeps its scores and outputs, but its cases' inputs come back as
  `datasetCase: null` from `GET /evaluations/runs/:id/cases`, and pairwise
  verdicts mark those cases `missing_dataset_case`. `executionVisibilityWhere`
  now takes only `{ user: { id }, unattributedReads }`, as
  `conversationVisibilityWhere` does (a full session still fits).
- **The `provider-model-auditor` agent no longer has write tools bound**
  (t-774). It held `apply_audit_changes`, `add_provider_models` and
  `deactivate_provider_models`, so the audit's `discover_new_models` turn,
  whose prompt carries web search results, could change the Model Matrix
  before the workflow's approval step. The workflow's own write steps run
  under the workflow and never needed the binding. The reconcile removes the
  three bindings from existing instances. An admin who chatted with the
  auditor to apply changes directly now applies them through the audit's
  approval step or the Model Matrix.

- **The logger reduces every outbound URL it writes, whatever the key**
  (t-778). `Logger`'s sanitiser now passes each string in a log entry (the
  message, an error's message and stack, any field) through the new
  `loggableUrlsInText()` in `lib/logging/redact-path.ts`: an absolute
  http(s) URL keeps its origin and collapsed path and loses its query,
  fragment and userinfo. Log lines that carried a full outbound URL on
  purpose now show the reduced form. `collapseDynamicSegments` also judges a
  segment containing `:` part by part, so a Telegram-style
  `bot<id>:<secret>` segment collapses to `[param]`.
- **Admin trace surfaces show webhook and API URLs reduced** (t-777). The
  executions list, the execution detail and live routes, `report.md` (each
  with `inputData` / `outputData`) and the run streams (execute,
  execute-stream, rerun) apply `withDisplayUrls()` to values under keys
  ending in `url` or `urls`, and to an `external_call` source's
  `reference`; `runSupervisorAssessment` does the same before prompting the
  model, for the supervisor step and the review route. The approver's
  `GET /orchestration/approvals/:id/status` reduces each step's `input`
  only: the chat approval cards send the last step's output back to the
  agent as the workflow's result. The persisted trace keeps working URLs, so
  `{{steps.<id>.output.url}}` and resume are unchanged.
- **Webhook subscription audit entries record the URL origin, never the
  full URL or an email address** (t-785), including the update's `changes`
  diff; the knowledge fetch-url entry records the reduced `sourceUrl`
  (t-777). Existing audit rows are not rewritten.
- **Analytics page views keep only origin, collapsed path and attribution
  query parameters** (t-780). `url`, `path`, `search` and `referrer` on a
  page view, the providers' `window.location` fallbacks, GA4's
  `page_location`/`page_referrer`, PostHog's own `$current_url`-style
  properties (via `before_send`) and server-side tracking's page context
  are reduced by `lib/analytics/page-location.ts`; the query keeps only
  `ATTRIBUTION_QUERY_PARAMS` (`utm_*`, `gclid`, `fbclid`). Plausible now
  loads `script.manual.js`, so it records page views only through
  `PlausibleProvider.page()`: a fork relying on Plausible's automatic page
  views or its script extensions must check its setup.
- **Prisma 7.10.1 clears the `deepmerge-ts` alert (GHSA-ggr8-5vv4-36mx, high),
  and mermaid 12.2.0 clears the `katex` one (GHSA-238p-pmpm-9mq7, low)**
  (t-914). `@prisma/config` 7.10.1 depends on `deepmerge-ts` 8.0.2, so the
  0.12.0 note that only Prisma 8 would fix it no longer holds; mermaid 12.2.0
  depends on `katex` ^0.18. Prisma 7.10.1 also pins `mysql2` to 3.24.4, which
  meets the removal condition of the `prisma` → `mysql2` override added in
  0.14.0 (t-781), so that override and its `overrideReasons` entry are gone. A
  fork that merged the entry into its own `overrides` can remove it too.

## [0.14.0] — 2026-10-08

> **Alpha release.** Twentieth tagged Sunrise release. **MINOR bump**. It
> carries two multi-tenancy features, platform-owned system agents (§116) and
> per-org provider policy (§120), plus the install-org rules for shared
> settings (§107 t-751–t-753) and a security batch on logging, exports and
> outbound messages. Measured against `v0.13.0`: 50 PRs merged, no direct
> commits, 25 issues closed; the suite is 1,261 files and 25,968 tests.
>
> **`TENANCY_MODE=single` stays the default.** Entries that apply only at
> `multi` say so. §120 shipped without its check against a deployed `multi`
> install (an owner ruling); its behaviour is proved by its tests only.
>
> ## What a fork has to do
>
> **Six migrations.** None rewrites rows, but two take locks that scale with
> table size, so apply them off-peak on a large install:
> `chunk_key_per_org` builds a unique index on `ai_knowledge_chunk` (not
> `CONCURRENTLY`), and `conversation_owner_exclusive` validates a CHECK
> constraint by scanning `ai_conversation`. All six:
> `20260929180000_chunk_key_per_org`, `20260930120000_retire_builtin_template_rows`,
> `20261001100000_provider_jurisdiction`, `20261006120000_embed_visitor_conversations`,
> `20261006130000_conversation_owner_exclusive` and
> `20261006140000_execution_reply_conversation`. **Check each deployed database
> before applying `retire_builtin_template_rows`.** It switches off the twelve
> seeded `tpl-*` workflow rows, so a schedule wired to one is skipped and a run
> waiting on approval fails when approved. The entry under **Changed** gives a
> query that lists what is wired to each.
>
> **Before you deploy: clone any system agent whose prompt you customised.**
> Where the maintenance tick is scheduled, its `platformAgents` task reconciles
> each org within 15 minutes of the new code running; the first `db:seed` does
> too, whichever comes first. Both write each platform agent's behavioural
> fields back to Sunrise's definition, and the admin API now refuses those
> edits (the §116 entries under **Changed**).
> Provider, model, budgets, rate limit and retention stay yours. The
> agent-only seed units and the built-in template seeds are removed (see
> **Removed**), so a fork that edited one will see a modify/delete conflict.
> Carry an agent edit into a replacement registered from
> `lib/app/platform-agents.ts`. A template seed edit has nothing to carry over.
>
> **Already at `TENANCY_MODE=multi` with customer orgs?** From the moment the
> new code is live, every org but the install org is refused all AI calls
> (`provider_not_permitted`) until it is granted providers. The route that
> grants them, `PUT /api/v1/admin/orgs/[id]/providers`, arrives with the same
> deploy, so script the grants as an immediate post-deploy step. Erasure
> hooks and `collectAppSubjectData()` now run as the system scope at `multi`,
> so `requireOrgId()` throws inside them and a row they create needs an
> explicit `orgId`. Backup import runs from the install org only, until §109
> t-738.
>
> **Changes a build will not catch:**
>
> - **Sentry 11** collects request bodies, headers, cookies and gen-AI inputs
>   by default. A fork with Sentry on should set `dataCollection`, and add the
>   `scrubSentrySpan` / `scrubSentryEvent` hooks (both in **Security**).
> - **dotenv 18's `-r dotenv/config` preload ignores `dotenv_config_path=`.**
>   Set `DOTENV_CONFIG_PATH` instead.
> - **Logs.** `url` is gone from the request log context, `endpoint` collapses
>   ids and tokens to `[param]`, and a dozen log keys are renamed. Dashboards
>   and alerts on the old keys need updating.
> - **Behaviour.**
>   - A `judge_call` with a `threshold` now fails the step when the judge
>     returns no score, finds its criterion not applicable, or scores outside
>     0–1. A custom judge scoring 1–10 or 0–100, or a gate on
>     `eval-judge-context-precision`, fails on every run.
>   - A `tool_call` step now interpolates its `args`.
>   - Workflows can no longer send outreach on a conversation they were not
>     handling: pass `replyConversationId` only for a genuine reply.
>   - Recorded costs change: they use the model's real rates, and unpriced
>     turns are flagged.
>   - Reverts, imports and bulk agent actions now add agent versions, and
>     those routes return a retryable `409` on a version clash.
> - **Embed visitors.** Hook and webhook payloads for an embed visitor carry
>   `userId: null` plus `embedVisitorId`. Check `isEmbedUserId` before writing
>   a caller id into a `User` foreign key.
> - **Knowledge embedding.** A keyless remote embedding row now fails with
>   `missing_api_key`: mark a self-hosted one Local. The bare
>   `OPENAI_API_KEY` embedding fallback is removed.
>
> **Dependency alerts accepted for this release:**
>
> - `deepmerge-ts` (high), under the Prisma CLI.
> - `postcss-selector-parser` (moderate), under `@tailwindcss/typography`.
>   Both have a fix only in a new major version under their parents.
> - `katex` (low), under mermaid.
> - `sprintf-js` (moderate), under `mammoth` → `argparse`. No patched
>   release exists, and only mammoth's command-line tool uses argparse, which
>   Sunrise never runs.
> - `braces` / `micromatch` / `fast-glob` (high), under
>   `@next/eslint-plugin-next`. Lint-only. With `eslint-config-next` and the
>   plugin itself, this chain accounts for 5 of the 8 highs `npm audit`
>   reports.

### Added

- **`ComputedCost.unpriced`, `ModelInfo.pricingUnknown` and
  `isMatrixOwnedFigure(id, field)`** (#813, t-769). `calculateCost` returns
  `unpriced: true` when no rate was available, so a caller can tell "not
  priced" from "free"; `pricingUnknown` marks a registry entry that only a
  null-cost Model Matrix row supplied; `isMatrixOwnedFigure` says whether a
  registry figure follows its matrix row. See **Fixed**.
- **Platform agents: Sunrise's own agents, defined in code, with one instance
  per org** (multi-tenancy §116 t-724). The sixteen agents seeds used to write
  once, as the install org's rows, are now definitions in
  `lib/orchestration/agents/platform-agents.ts` (`CORE_PLATFORM_AGENTS`,
  `PlatformAgentDefinition`, `PLATFORM_AGENT_BASELINE`, `listPlatformAgents()`,
  `platformAgentsForOrg()`, `registerPlatformAgent()`). They are materialised
  as ordinary `isSystem` agents in **every** org by
  `reconcilePlatformAgents(orgId)`
  (`lib/orchestration/agents/reconcile-platform-agents.ts`), which runs from
  `createOrg`, from the new seed unit `021-platform-agents`, and from a new
  per-org maintenance job. At `multi` a new org's clean-up upload, MCP tool
  calls, evaluation judges and case generator now work with no manual step.
  `provider-model-auditor`, `audit-report-writer`, `pattern-advisor` and
  `quiz-master` stay in the install org only (the last two, the Learn page's,
  help the install's app admins; t-733). **At `single` the install org's agents are the same rows as before**:
  a fresh `db:seed` produces the same sixteen, field for field (`cleanup-agent`
  now also gets its `v1` version, which the old seed order skipped). See
  [`platform-agents.md`](./.context/orchestration/platform-agents.md).
- **A new fork seam, `lib/app/platform-agents.ts` → `initAppPlatformAgents()`**
  (§116 t-724). It registers a fork's own platform agent, or replaces a
  Sunrise one by slug (logged at warn). Run once, lazily, through
  `createAppInitGate`. It ships empty, with a new row in
  `tests/unit/lib/app/defaults.test.ts`.
- **`platformAgent: 'code' | 'org'` on `AgentFieldDescriptor`, and
  `platformAgentFieldNames()`** in `agent-field-registry.ts` (§116 t-724).
  This is who owns a field on a platform agent. It is required on every core
  field, so a new `AiAgent` column must take a side and (if `'code'`) a
  baseline value. It is optional on a fork's `appAgentFields`: a fork field
  without it is ignored by the reconcile.
- **A `platformAgents` background task on the maintenance tick** (§116 t-724),
  appended to the `backgroundTasks` list the tick route returns. Every 15
  minutes, per org, it reconciles an org whose platform agents are behind
  the running code, or still missing a capability or tag its agents declare
  or its copy of the patterns knowledge (t-726).
  Otherwise it is one `Org` read per org. It records its
  progress in a new platform-owned `Org.settings.platformAgents` key, beside
  `retention`. Every other key in `settings` is preserved.
- **`listActiveOrgIds(db?)`** takes an optional client (§116 t-724), for a
  caller holding its own connection, such as the seed runner.
- **`GET /admin/orchestration/agents/:id` returns `platformAgent`** (§116
  t-725): `{ lockedFields, tunableFields, bindingsLocked }` on a system agent,
  `null` on an org's own. It is the split the API enforces, and the agent form
  renders from it. **`getPlatformAgent(slug)`** in `platform-agents.ts` reads
  the registry by slug.
- **`getOrCreateDefaultKnowledgeBase(db?)`** takes an optional client (§116
  t-726), as `listActiveOrgIds` does. **`materialisePatternsKnowledge()`**,
  **`loadPatternsChunks()`** and **`parseSeedChunks()`** in `seeder.ts`, and
  the constants in the new `lib/orchestration/knowledge/patterns-knowledge.ts`
  (`PATTERNS_DOCUMENT_SLUG` among them), are the patterns knowledge's per-org
  seam.

- **`LlmProvider.embedMany?(texts, { model, dimensions?, inputType? })`**, with
  the `EmbedManyOptions` / `EmbedManyResult` types (t-740). This is how
  knowledge ingestion and search now reach an embedding vendor: through the
  provider manager, counted by the in-flight Proxy like chat, instead of the
  embedder's own `fetch`. Implemented by `VoyageProvider` and
  `OpenAiCompatibleProvider`, and classified `track` in `METHOD_DISPOSITION`.
  It is optional, so a fork's provider class written against the older contract
  still compiles, but such a class cannot be used for knowledge embedding
  (`embedding_unsupported`). Implement it to make it usable. It must return
  plain `number[]` vectors in input order, send `dimensions` only when given
  one, and refuse redirects. `OpenAiCompatibleProvider` asks for
  `encoding_format: 'float'`, because the `openai` SDK's base64 default decodes
  to `Float32Array`.
- **A call-time provider gate** (§120 t-741). Every vendor call through the
  provider manager (`chat`, `chatStream`, `embed`, `embedMany`, `transcribe`,
  `transcribeStream`) now asks the provider eligibility rule first, per call,
  and a refused call throws `ProviderCallRefusedError` (a `ProviderError`,
  code `provider_not_permitted`, with a `reason` of `'policy'` or
  `'no_org_scope'`) from `provider-eligibility.ts`. Until now the
  rule was only consulted where a provider was chosen, from a hand-maintained
  list of sites; a site missing from it now chooses less well but cannot send
  a call the rule refuses. To tell the rule where a provider came from,
  `getProvider(slug, context?)` and `getProviderWithFallbacks(primary,
  fallbacks, provenance?)` take a new optional argument, and
  `ResolvedAgentBinding` gains `provenance`. **A call made without one is
  permitted only if the rule permits it both as `'primary'` and as
  `'explicit'`**, the two things a lone provider fetched by name can be, so a fork
  calling `getProvider` directly should pass a context. At `TENANCY_MODE=multi`
  a vendor call outside any org scope, or inside `runAsSystem`, is refused.
  At `single` with no rule registered (the default), nothing changes.
  `listModels` and `testConnection` are not gated. See
  [`llm-providers.md` → The call-time gate](./.context/orchestration/llm-providers.md#the-call-time-gate).

- **A provider credential seam: `lib/app/provider-credentials.ts`**
  (`initAppProviderCredentials`, primitive `registerProviderCredentialResolver`
  in `lib/orchestration/llm/provider-credentials.ts`) (§120 t-744). Where a
  provider row's API key comes from: by default the env var it names, as
  before; a fork can resolve keys from a gateway, a vault reference or workload
  federation, or give each org its own. A resolver returns the key and a
  non-secret `identity`, and is asked on every `getProvider` with the org in
  context. Sunrise still stores no tenant's key. A resolver or registration
  that throws refuses the credential (`credential_unavailable`) rather than
  falling back to the environment. Also exported: `hasProviderCredential`
  (can this row be called), `hasProviderKey` (does it have a key — the admin
  `apiKeyPresent` flag), `filterProvidersWithCredential` and `readEnvKey` from
  the seam module; `breakerKeyOf` and `getProviderIfBreakerClosed` from the
  provider manager; `getCircuitBreakerStatusForProvider` /
  `resetBreakersForProvider` from the circuit breaker. The
  `circuit_breaker_opened` webhook gains `perCredential`, and its
  `providerSlug` stays the plain slug. See
  [`llm-providers.md` → Provider credentials](./.context/orchestration/llm-providers.md#provider-credentials-fork-seam).

- **Per-org approved providers at `multi`** (§120 t-742). The install org may
  use every provider. Every other org may use only the providers a platform
  admin has granted it, and starts with none. The grant is the org's new
  platform-owned `Org.settings.providers` slice,
  `{ approved: string[], jurisdictions?: string[] }`, which stores provider row
  ids, so a grant survives a rename and does not pass to a new provider created
  under a deleted one's slug. It is enforced inside
  `resolveEligibleProviders`, so it applies at every selection site and in the
  call-time gate on every vendor call. A fork's `registerProviderEligibility`
  rule now runs on what core's rule permitted, so it can narrow the org's set
  and never widen it. At `single` nothing changes. See
  [`llm-providers.md` → Per-org approved providers](./.context/orchestration/llm-providers.md#per-org-approved-providers-core-at-multi).
- **`GET` / `PUT /api/v1/admin/orgs/[id]/providers`** (§120 t-742). Platform
  admins read and replace an org's approved providers and jurisdictions. Each
  replace writes an `org.providers.replace` audit row. The install org has no
  set and a `PUT` naming it is refused. The `PUT` names providers by slug and
  must state `jurisdictions` (`null` lifts the restriction); an unknown slug
  is a 400, and a clash with a concurrent settings write is a 409
  (as it now is on `PATCH /api/v1/admin/orgs/[id]`). Both return each grant as
  `{ id, slug }`. Also
  exported: `readOrgProviderPolicy` / `writeOrgProviderPolicy` /
  `isSettingsWriteConflict` from `lib/tenancy/org-settings.ts`,
  `orgProviderPolicySchema` / `orgProviderPolicyInputSchema` /
  `jurisdictionSchema` from `lib/validations/tenancy.ts`, and
  `lib/orchestration/llm/org-provider-policy.ts`.
- **`AiProviderConfig.jurisdiction`** (§120 t-742; migration
  `20261001100000_provider_jurisdiction`): a nullable, upper-cased code for
  where the vendor processes data, writable through the provider create and
  update APIs. An org held to jurisdictions is permitted only providers
  recorded in one of them. A provider with none recorded matches no
  restriction.

- **Saving an agent or workflow step that names a provider the org is not
  approved for is refused at `multi`** (§120 t-743). Agent create, update,
  clone and version restore return 400 `VALIDATION_ERROR`, with
  `details.unapprovedProviders` and a per-field `details.errors` entry; only
  providers the write introduces are checked, so a stranded agent can still
  be edited. A workflow step `modelOverride` whose provider is not approved is
  a new semantic error, `PROVIDER_NOT_APPROVED`: create, save-as-template,
  publish and rollback refuse it (publish and rollback only for a provider the
  new version introduces), `/validate` reports it, and execution does not
  check it.
  `semanticValidateWorkflow` takes a new optional
  `{ approval: { held?, onUnreadable? } }` argument for it; that check also
  covers `supervisor` steps' overrides. Also exported:
  `findUnapprovedModelOverridesIn` and `assertWorkflowProvidersApproved`. Bundle and backup import keep such agents
  and workflows and add a warning. New helpers: `unapprovedProviders` in
  `org-provider-policy.ts`, `lib/orchestration/agents/provider-approval.ts`, and
  `findUnapprovedModelOverrides` in `semantic-validator.ts`. At `single`
  nothing changes. See
  [`llm-providers.md`](./.context/orchestration/llm-providers.md).

- **An Organisations page, and approved providers shown in the agent UI**
  (§120 t-745). `/admin/orgs` lists every org and `/admin/orgs/[id]` edits its
  approved providers and jurisdictions (under Management in the sidebar);
  rename, suspend and members stay API-only. The agent form offers a provider
  the org is not approved for disabled, with the reason, and an agent stranded
  by a later policy change shows it in the agents list and on its edit page.
  New response fields: `approvedForOrg: boolean | null` on each row of
  `GET /api/v1/admin/orchestration/providers`, and
  `_unapprovedProviders: string[] | null` on each agent from
  `GET /agents` and `GET /agents/:id` (on `AiAgentListItem` too; `null` when
  that is unknown: no org in scope, or the policy could not be read). New
  helpers `strandedAgentProviders` and `refusedProvidersOrUnknown` in
  `lib/orchestration/agents/provider-approval.ts`. At `single` every provider
  is approved and nothing is disabled.

- **Every-org usage on the shared-settings read API, and the scope that
  counts it** (§107 t-752). The new fields name the caller's org's agents and
  count other orgs' without naming them. All are `0` at `single`.
  - `GET /provider-models` and `GET /providers/:id/models` add
    `otherOrgAgentCount` per model.
  - `GET /capabilities` adds `_otherOrgAgentCount` per item.
  - `GET /capabilities/:id/agents` keeps its array and adds
    `meta.otherOrgAgentCount`.
  - The counts run in the new `runAsCrossOrgCount()`
    (`lib/tenancy/context.ts`). It is the `runAsSystem` bypass logged at
    debug, because the admin pages ask on every load. The always-run
    `tests/unit/lib/tenancy/cross-org-count-sites.test.ts` confines it to
    `lib/orchestration/admin/global-config-usage.ts`.

- **Shared-settings pages are read-only outside the install org, at `multi`**
  (§107 t-753). They say so before a write is refused (t-751): a notice with
  a button that switches the session to the install org, and create, edit,
  delete and toggle actions hidden or disabled. This covers providers, the
  model matrix, capabilities, agent profiles, knowledge tags, the MCP pages,
  feature flags, orchestration settings and its backup import, the setup
  wizard and the provider-detection banner. The admin layout reads
  `getSharedSettingsAccess(session)` (new,
  `lib/tenancy/shared-settings-access.ts`) once per request and provides it;
  the switch is offered only to a member of the install org. From the new
  `components/admin/shared-settings-access.tsx`: components ask
  `useSharedSettingsReadOnly()` (and `useIsInstallOrg()` for install-only
  actions), pages render `<SharedSettingsReadOnlyNotice />`, a server page
  wraps its create link in `<SharedSettingsEditOnly>`, and a disabled save
  gets `<SharedSettingsSaveHint />`. Outside the provider the components
  are editable as before, but `useIsInstallOrg()` answers `false`, so the
  install-only model audit is hidden until a provider says otherwise. `sessionActingOrgId()` (new, `lib/tenancy/entry.ts`) is
  the one derivation of a cookie session's org that this and
  `GET /api/v1/orgs` share. Nothing changes at `single`. **Forks:** an admin
  component of yours that writes one of the `GLOBAL_CONFIG_MODELS` should ask
  the hook too; the server refuses the write either way.

### Changed

- **Reverting an agent's instructions, importing an agent over it, restoring a
  backup over it, and bulk activate / deactivate / delete now each add an agent
  version** (t-779). `POST /admin/orchestration/agents/:id/instructions-revert`,
  `POST /admin/orchestration/agents/import`, `POST /admin/orchestration/backup/import`
  and `POST /admin/orchestration/agents/bulk` used to change an agent's
  versioned config without one, so its newest version no longer matched what
  it ran. Version history now shows each such change as a new vN, summarised by
  the fields it changed; an agent created by an import gets a v1, and an agent
  with no history keeps its prior config as v1 first. A write that leaves an
  agent matching its newest version adds none. These routes, like PATCH, now
  return a retryable `409` when a concurrent edit takes the version number. The
  version-history diff also stops reporting an object field as changed when only
  its key order differs. The workflow `chat_turn` step reads an agent and its
  newest version in one snapshot, so an edit committed mid-read cannot pin a
  turn to a version it did not run.
- **The Model Matrix no longer overrides the price or context window of a
  model the registry already knows** (#813, t-769). A positive figure from the
  static map or OpenRouter now wins over the row's blended rate and context
  bucket, at runtime and in `GET /admin/orchestration/models`. An operator who
  relied on editing the matrix to re-price a known model must now do it
  elsewhere; a model only the matrix knows is still priced from its row.
- **Log keys renamed so word-based redaction leaves them readable** (#951).
  The logger now redacts any key containing a sensitive word (see Security),
  which would also hide non-secret keys such as `tokenId` or `hasApiKey`, as
  their snake_case forms already were. Sunrise's own such keys are renamed;
  dashboards or alerts reading the old keys should switch:
  - `missingEnv` (a list of unset variable names) replaces the `has*`
    booleans in the email, S3 and WhatsApp configuration warnings;
  - `deliveryStatus` / `messageId` replace `emailStatus` / `emailId` in the
    invitation and contact routes; `deliveryEnabled` replaces `emailEnabled`;
    `verificationRequired` replaces `requireEmailVerification`;
  - `grantedKey` replaces `tokenKey` (storage token mismatch); `recordId`
    replaces `tokenId` (embed and invite token refusals, embed-token admin
    routes); `keyId` replaces `apiKeyId` (unscoped MCP knowledge search);
    `usage` replaces `tokenUsage` (evaluation completed).
  - The sensitive-field lists drop their `_` spellings (`api_key`,
    `first_name`, …): one letters-only spelling now covers every form.
- **A `tool_call` step interpolates its `args`** (t-770). Every string in an
  authored `args` object now resolves `{{input.…}}`, `{{<stepId>.output}}`,
  `{{trigger.…}}` and the rest, as every other step type's config already did;
  objects and arrays are walked, with the same walker the admin trace viewer
  uses. As in every step type, an interpolated value is a string: a reference
  to a number or an object arrives as its text, so pass structured args with
  `argsFrom`. Args taken from `argsFrom` or the `inputData` fallback are data
  and are passed through unchanged. **For a fork:** a
  `tool_call` whose `args` held literal `{{…}}` text meant to reach the
  capability verbatim now gets it interpolated (a missing reference becomes
  the empty string).
- **A `judge_call` step with a `threshold` now fails when the judge does not
  properly score** (§77 t-747). It used to report `passed: true` whenever the
  judge returned no score — a vendor error, no provider, the org's provider
  policy refusing it (common at `multi` since §120), a reply that was not
  `{score, reasoning}` JSON, or a platform judge finding its criterion not
  applicable (for example faithfulness and citation judges on an answer with no
  `[N]` markers, correctness, recall and answer-similarity judges with no
  expected output, the brand-voice judge with no voice) — and compared an
  out-of-range score as if it were valid. So a quality gate let through
  anything the judge did not properly score. The step now throws, with the
  judge's `errorCode`, `judge_not_applicable` or `judge_score_out_of_range`, and
  its `errorStrategy` decides: the default `fail` fails the run, `retry`
  retries unless the cause cannot change, `fallback` routes to the author's
  step. **An existing workflow whose judge sometimes fails, or gates on a
  criterion that does not always apply, will now fail where it used to pass
  unjudged; so will a gate on `eval-judge-context-precision`, which this step
  passes no citations, and one on a custom judge that scores outside 0–1
  (1–10, 0–100), on every run.** Without a threshold, nothing changes.
- **`@sentry/nextjs` 11, mermaid 12 and dotenv 18** (t-758). Core calls Sentry
  only through `lib/errors/sentry.ts`, whose calls are unchanged, and ships no
  `Sentry.init`. **A fork that configures Sentry:** v11 collects request and
  response bodies, headers, cookies, query and database parameters and gen-AI
  inputs and outputs by default, and Sunrise's agents carry personal data
  through all of them; set `dataCollection` as
  [`sentry-setup.md`](./.context/monitoring/sentry-setup.md) shows, and import
  `withSentryConfig` from `@sentry/nextjs/config`. Mermaid 12 lays diagrams out
  with ELK and a new default look. dotenv 18 adds a CLI and an opt-in fast
  parser, and `config({ path })` is unchanged, but **its `-r dotenv/config`
  preload no longer reads `dotenv_config_path=` from the command line**: it
  loads `.env` and ignores the argument. Set `DOTENV_CONFIG_PATH=.env.local`
  in the environment instead (`scripts/diagnose-eval-run.ts` and
  `verify-eval-run.ts` now say so).
- **At `multi`, a fork's erasure hooks and subject-export collector run as the
  system scope** (§107 t-748). `registerErasureCleanupHook`'s
  `cleanupExternal` and `scrubInTransaction`, and `collectAppSubjectData()`
  (`lib/app/data-export.ts`), used to run in whatever org the caller had
  entered: the session's active org, or none from an admin API key, where a
  tenant-owned query threw. A person's rows can sit in several orgs, so they now
  run as `runAsSystem`. Filter every query on the subject you are handed, since
  an unfiltered one reaches every org's rows. There is no org to ask for:
  `requireOrgId()` throws, and a tenant-owned row a hook creates is not stamped,
  so write its `orgId` explicitly. At `single` nothing changes.
- **The browser-tab icons moved from `public/` to `app/favicon.ico` and
  `app/icon.svg`** (#640). Next links both from `<head>` itself, so the SVG
  (vector, and the only kind that can follow `prefers-color-scheme`) is now
  actually served; before, nothing linked `public/favicon.svg`. Rebranding is
  replacing those two files, with no `app/layout.tsx` edit. A fork that
  replaced either `public/` icon merges cleanly: the files move unchanged
  upstream, so git carries the fork's own icons to `app/favicon.ico` and
  `app/icon.svg`. **If you wrote a `metadata.icons` block into
  `app/layout.tsx`, drop it** — a link to `/favicon.svg` now 404s. Don't add
  icons back to `public/`: `public/favicon.ico` next to `app/favicon.ico` makes
  `/favicon.ico` a 500 in dev ("conflicting public file and page file").
- **At `TENANCY_MODE=multi`, an org other than the install org can no longer
  call any AI provider until it is granted one** (§120 t-742). An install
  that is already at `multi` with customer orgs must grant each one its
  providers with `PUT /api/v1/admin/orgs/[id]/providers` when it takes this
  release, or their chat, workflow, embedding and transcription calls are
  refused with `provider_not_permitted`. Single-tenant installs are
  unaffected.
- **Provider clients, circuit breakers and in-flight counts are keyed per
  credential** (§120 t-744), on `credentialKey(slug, identity)`: the bare slug
  for the install's shared credential, so nothing changes until a credential
  resolver returns another identity. `getProviderWithFallbacks` now also
  returns `breakerKey`; pass it (or `breakerKeyOf(provider)`) to `getBreaker`
  instead of the slug. The admin provider list and health route aggregate a
  provider's breakers, and the live-engine dashboard's in-flight `provider` is
  that key. A provider's breaker is checked once it is fetched (that is what
  says which credential applies), and a chat turn that fails over credits its
  success to the provider that served it, not the primary it left — which had
  cleared the failure just recorded. Reachability checks (auto-pick, the agent
  form preview, the clean-up agent's pin, the admin model routes) and the admin
  `apiKeyPresent` flag now ask the credential seam instead of reading
  `process.env`.
- **An eligibility rule now also decides operator-chosen providers, at call
  time** (§120 t-741). Selection still never reroutes an explicit
  `agent.provider`, a step's `modelOverride`, a pinned embedding default, or an
  `EVALUATION_*` env var, but the call-time gate refuses one the rule refuses,
  asking it with `source: 'explicit'` and `primarySlug` set to that provider
  (the context keeps its contract: `primarySlug` is `null` only for
  `'primary'`). So a fork rule that barred a provider only for `'primary'` /
  `'system'` behaves as before, and one that barred it for `'explicit'` too
  now stops agents that name it, where before it only removed it from their
  fallback lists. The pinned **audio** default is now asked at selection, as
  `'explicit'`, and a refused pin falls through to the next permitted audio
  row, as an unreachable pin already did. A refusal counts as a request fault:
  chat does not fail over from it, a workflow step does not retry it and fails
  with code `provider_not_permitted` (as a refused task default already did)
  whichever executor wraps it, a fork's included — `ExecutorError` now takes
  that code and a non-retriable verdict from a refusal within ten levels of
  its `cause` chain (the engine's `executor_threw` wrapper keeps its code and
  only becomes non-retriable),
  no circuit breaker records it, and the retroactive-review route answers 403
  `provider_not_permitted` for a refused `modelOverride` or
  `EVALUATION_JUDGE_MODEL`.
- **`getProvider` prefers a slug match over a name match** (§120 t-741). It
  used one unordered `findFirst` over both, so a caller holding one row's slug
  could be handed a different row whose name equalled it. A name lookup is no
  longer cached under the name: it queries on each call, and reuses the slug's
  cached instance rather than rebuilding it.

- **Admin edits to a system agent's platform-owned fields no longer
  survive** (§116 t-724). This is the upgrade to look at. On the first
  reconcile after deploying (the maintenance tick runs one within 15 minutes,
  and so does the first `db:seed`, whichever comes first), and on every
  reconcile after that, each
  platform agent's name, description, instructions, temperature, max tokens,
  knowledge settings, visibility, persona, guardrails and brand voice are
  written back to the definition's. So are its capability bindings (stray ones removed, disabled ones re-enabled), except `mcp-system`'s, which stay the org's so strict-mode grants survive, and its knowledge-tag grants
  (document grants cleared). A version row records each change. **Provider,
  model, fallback providers, provider config, monthly budget, per-turn cap,
  rate limit and retention are the org's, and are never touched.** Before this, re-seeding overwrote the prompts (and descriptions) of the judges, the case generator and `mcp-system`, refreshed `cleanup-agent`'s prompt only while it had never been edited, and left the others alone. An install that customised a system agent's
  prompt should recreate it as its own agent (clone it) before upgrading.
  The API now refuses these edits (§116 t-725, below).
- **The admin API refuses an edit to what the platform owns on its agents**
  (§116 t-725). On a system agent, `PATCH /agents/:id` returns 403 for a
  change to any field the agent field registry marks `platformAgent: 'code'`,
  naming the fields. That widens the old three (slug, instructions,
  deactivation) to every behavioural field, the profile link and the grants,
  and `isActive: true` is now refused too, so a retired agent stays off. A
  field sent unchanged passes, so a client echoing the whole agent back is
  refused only for what it changed. The org's fields (provider, model,
  fallbacks, provider config, budget, per-turn cap, rate limit, retention)
  stay writable. The binding routes refuse attach, detach and switching a
  binding on or off (its `customConfig` and `customRateLimit` stay writable,
  since the reconcile never writes them; `mcp-system`'s bindings stay the
  org's). `PATCH
  /agents/:id/widget-config` refuses a system agent. Version restore applies
  only the org's fields and leaves the grants. **A client that edited a
  system agent's prompt or settings through the API now gets a 403** where it
  used to get a 200 that the next reconcile undid.
- **Platform slugs are reserved** (§116 t-725). Creating or renaming an agent
  to a registered platform slug (a Sunrise one, install-only included, or one
  a fork registers) returns 400 on `slug`. Clone refuses one the caller chose
  and skips past a generated one, and `POST /agents/import` and the config
  restore skip such an agent with a warning. An org that already has an agent
  of its own under such a slug keeps it, but the clean-up and `mcp-system`
  lookups, the patterns-tag grant, the quiz master on the Learn page and in
  saved quiz scores, and every load by a platform slug in chat (the judges and
  case generator), in workflow `agent_call`, `chat_turn` and orchestrator
  steps, in consumer and admin chat, and in the validation and cost estimates
  that check those slugs ahead of a run, now match
  only system agents, so that org
  gets "not found" instead of its own agent run in the platform's place.
- **The agent form shows a platform agent's platform-owned fields read-only**
  and never sends them (§116 t-725). Its banner says what the org can change.
  The capabilities tab keeps Configure (custom config and rate limit) but not
  attach, detach or the switch, except on `mcp-system`; the embed tab keeps
  its tokens but not the widget appearance, and the instructions history
  drops Revert. Leaving the config or rate limit blank in Configure now
  clears it (a blank used to leave the old value in place).
  **"Audit Models" shows in the install org only**, and the
  dashboard's agent count excludes system agents.
- **`AiKnowledgeChunk.chunkKey` is unique per org, and the patterns knowledge
  follows its agents** (§116 t-726, t-733). Migration
  `20260929180000_chunk_key_per_org` replaces the global `UNIQUE (chunkKey)`
  with `UNIQUE (orgId, chunkKey)`, so `chunkKey` alone is no longer a
  `findUnique` / `upsert` key: a fork that looks a chunk up by it must add
  the org. The platform-agent reconcile writes the "Agentic Design Patterns"
  document, its 191 chunks and tag link into an org's own default knowledge
  base, without embeddings, wherever an agent declares the patterns tag: in
  core, the install org only. A fork agent that declares it takes a copy into
  every org it is for. `seedChunks()` and `POST /knowledge/seed` write into
  the caller's org's default knowledge base, are idempotent by the
  document's slug rather than its name, and no longer grant the tag to the
  pattern advisor and quiz master themselves: the reconcile does. **An
  existing copy is never refreshed**, as before: an org holding one from an
  earlier `chunks.json` keeps it, with a warning. `npm run
  db:seed:embeddings` embeds the install org's chunks, and now runs at
  `multi` too.
- **Seeds `005-pattern-advisor`, `008-mcp-server` and `010-model-auditor` no
  longer create agents** (§116 t-724). They still seed the pattern and cost
  capabilities, the MCP server config and resources, and the audit
  capabilities and workflow. Their content changed, so each re-runs once.
- **The built-in workflow templates are served from code, to every org**
  (§116 t-727). `GET /api/v1/admin/orchestration/workflows/templates` now
  returns `BUILTIN_WORKFLOW_TEMPLATES` from code, then the calling org's own
  template rows (`lib/orchestration/workflows/template-catalogue.ts`), and
  the new-workflow and edit pages read their "Use template" list from it.
  At `multi` every org's builder now offers all twelve. **The endpoint's
  response changed:** each entry is `{ source: 'builtin' | 'custom', slug,
  name, description, workflowDefinition, patternsUsed, metadata }`; it is no
  longer paginated (at most 100 of the org's own, with `meta.customTruncated`
  true when that cap cut the list), and the `category` filter
  is gone. `source` stays, but a value other than `builtin` or `custom` is
  now a 400 rather than ignored.
- **The seeded built-in template rows are retired on upgrade** (§116 t-727).
  Migration `20260930120000_retire_builtin_template_rows` switches each of
  the twelve `tpl-*` rows off and clears its template flag, keeping the row,
  its versions and its executions. **Check each deployed database first**:
  anything wired to one of those rows stops when it is switched off (a
  schedule is skipped, and a run waiting on approval fails when approved).
  This query lists what is wired to each:

  ```sql
  SELECT w.slug, w."isActive",
    (SELECT count(*) FROM ai_workflow_schedule s WHERE s."workflowId" = w.id) AS schedules,
    (SELECT count(*) FROM ai_workflow_trigger t WHERE t."workflowId" = w.id) AS triggers,
    (SELECT count(*) FROM ai_workflow_execution e WHERE e."workflowId" = w.id
       AND e.status IN ('pending', 'running', 'paused_for_approval')) AS open_runs,
    (SELECT count(*) FROM ai_agent_capability c
       WHERE c."customConfig" -> 'allowedWorkflowSlugs' ? w.slug) AS run_workflow_bindings
  FROM ai_workflow w
  WHERE w."isTemplate" AND NOT w."isSystem"
    AND w.slug IN ('tpl-customer-support', 'tpl-content-pipeline',
      'tpl-saas-backend', 'tpl-research-agent', 'tpl-conversational-learning',
      'tpl-data-pipeline', 'tpl-outreach-safety', 'tpl-code-review',
      'tpl-autonomous-research', 'tpl-cited-knowledge-advisor',
      'tpl-scheduled-source-monitor', 'tpl-inbound-conversation-handler')
  ORDER BY w.slug;
  ```

  Also look for code or external callers naming a `tpl-*` slug, such as a
  seed creating a schedule, or a caller of
  `/api/v1/webhooks/trigger/tpl-…`. For a row that is in use, either switch
  it back on from the workflows list (it keeps its slug, schedules and
  triggers, and runs as an ordinary workflow), or recreate it with **Use
  template** and move its schedule or trigger over. Backup export and import
  now skip a built-in slug carried as a template, so a backup taken before
  the upgrade cannot bring a seeded row back; a row switched back on is an
  ordinary workflow and is backed up as one.

  **A fork that added its own templates** to `BUILTIN_WORKFLOW_TEMPLATES`
  also had seed 004 write them as rows, and this migration names only the
  twelve core slugs. Add a migration of your own with the same `UPDATE` for
  your slugs; until then those rows stay active templates, hidden from the
  "Use template" list (the code version is served instead) but listed on
  the workflows page.

- **The provider manager now SSRF-checks a configured Voyage `baseUrl`** at
  build time (t-740), as it already did for OpenAI-compatible rows. Knowledge
  text is posted there by `VoyageProvider.embedMany`, which honours the row's
  `baseUrl` as the knowledge embedder did; the embedder used to run this check
  itself. A Voyage row whose `baseUrl` fails the guard now fails to build with
  `unsafe_base_url`. As for OpenAI-compatible rows, loopback is allowed only
  when the row is marked Local.
- **Knowledge embedding now goes through the provider manager's build rules**
  (t-740), with three consequences for existing installs:
  - **Keyless remote endpoints.** An OpenAI-compatible embedding row that is
    not marked Local and has no API key used to embed, because the embedder
    sent no `Authorization` header. The manager requires a key for a
    non-local row, as it always has for chat, so that row now fails with
    `missing_api_key`. For a keyless self-hosted server (TEI, vLLM), mark the
    row Local, which also costs it at $0. For a hosted one, set its API key.
  - **Timeouts.** A batch of more than one text gets at least 5 minutes
    (`EMBEDDING_BATCH_TIMEOUT_MS`), where the old embedder set none. A single
    text, such as a search query inside a chat turn, keeps the row's own
    timeout.
  - **Test model.** The admin **Test model** action for an embedding model
    (`POST /api/v1/admin/orchestration/providers/[id]/test-model`) now calls
    `embedMany` with the model under test. It used to call `embed`, which
    ignored that model and, on Voyage, the row's `baseUrl`.

- **`listMcpResources()` and `resources/list` no longer return templated
  resources** (#823). A row whose URI has a `{param}` expression (for example
  `fork://project/{slug}`) used to appear in both `resources/list` and
  `resources/templates/list`, offering clients an entry that could only be read
  with the literal `{slug}`. It now appears in `resources/templates/list`
  only. `listMcpResources()`, exported from `@/lib/orchestration/mcp`, keeps its
  name and type but returns only concrete rows, so a fork that called it to
  enumerate every enabled row (templates included) should call
  `listMcpResourceTemplates()` as well. `isRegisteredMcpResourceUri()` is
  unchanged: it still matches a concrete URI against template rows.

- **At `multi`, shared settings change only from the install org** (§107
  t-751). Providers, provider models, capabilities, agent profiles, knowledge
  tags, feature flags, MCP exposure and server config, and orchestration
  settings are one row serving every org, so a change made by a platform
  admin switched into a customer's org landed in every org. The rule is
  `canChangeSharedSettings()` in the new `lib/tenancy/shared-settings.ts`:
  the install org or a system scope only, and never a call stack that entered
  no org.
  - **Routes:** `withAdminAuth` takes a new option,
    `{ writesSharedSettings: true }`, and 34 write handlers declare it. At
    `multi` the guard refuses a session entered into any org but the install
    org with a 403 whose `details.reason` is
    `shared_settings_install_org_only`. An unbound admin API key, which
    enters no org, is still allowed. Reads are unchanged.
  - **The backup import** (`POST …/backup/import`) is one of them. At `multi`
    it now runs from the install org only, until §109 t-738 splits a
    backup's shared settings from the importing org's own data.
  - **Capabilities:** `BaseCapability` has a new declarative
    `writesSharedSettings` flag, set by `add_provider_models`,
    `deactivate_provider_models` and `apply_audit_changes`. The dispatcher
    refuses a declared capability, with the error code
    `shared_settings_install_org_only`, before approval or execution.

  **Forks:** a route of yours that writes one of the `GLOBAL_CONFIG_MODELS`
  must declare the option, and a capability class that writes one must set
  the flag. The always-run `tests/unit/scripts/ci/shared-settings-writes.test.ts`
  names any that doesn't. Nothing changes at `single`.

### Deprecated

- **`LlmProvider.embed`** (t-740). It cannot choose a model or dimension or
  report usage, and knowledge embedding never used it. Use `embedMany`. It
  will be removed at the next MAJOR. Until then it stays for fork provider
  classes and the admin test-model route.

### Removed

- **The agent-only seed units `006-quiz-master`, `016-evaluation-judges`,
  `017-case-generator-agent`, `018-rag-evaluation-judges` and
  `020-cleanup-agent`** (§116 t-724), replaced by `021-platform-agents`. Their
  prompts moved verbatim to
  `lib/orchestration/agents/platform-agent-definitions/`. A fork that edited
  one of these files will see a modify/delete conflict. Carry the edit into a
  replacement registered from `lib/app/platform-agents.ts` instead.
- **The seed units `004-builtin-templates` and `005-backfill-step-descriptions`**
  (§116 t-727). The built-in templates are no longer rows, so nothing mirrors
  them. A fork that added a template to `BUILTIN_WORKFLOW_TEMPLATES` has it
  served from code with no change, but its old row needs retiring (see the
  migration entry above). A fork that edited either seed will see a
  modify/delete conflict; there is nothing to carry over.
- **`SYSTEM_AGENT_PROTECTED_FIELDS`** from `agent-field-registry.ts` (§116
  t-725). The three fields it named are now three of many:
  `platformAgentFieldNames('code')` is the list the API and version restore
  hold a system agent to.

- **The bare `OPENAI_API_KEY` embedding fallback, and `UNCONFIGURED_OPENAI_SLUG`
  (`'env:openai'`)** from `knowledge/embedder.ts` (t-740). The embedder's last
  resort sent documents to `api.openai.com` off the env var alone, with no
  provider row an admin could see. It dated from before provider rows and
  env-key detection existed. **Upgrade check:** your install is unaffected if
  Settings has an embedding model selected, or an active OpenAI, Voyage or
  local provider row exists. If neither, add OpenAI as a provider (the
  Providers page detects `OPENAI_API_KEY` and creates it in one step). It then
  produces the same model and 1536-dimension vectors, so nothing needs
  re-embedding. Until you do, a document upload fails with an error that names
  the fix (the server logs a `warn` saying the same), and **Generate
  Embeddings** stays disabled behind the knowledge page's "Add an embedding
  provider" banner. Existing embeddings are untouched. A fork eligibility rule naming `env:openai` now matches nothing.

### Fixed

- **Recorded AI costs use the model's real rates, and a turn nobody could
  price is marked as such** (#813, t-769). **Recorded costs change.** Three
  defects, one fix each:
  - Once the Model Matrix had been loaded into the model registry, a matrix
    row's single blended rate replaced the registry's separate input and output
    rates (gpt-4o-mini cost its 0.375 blend on both sides), and its coarse
    context bucket (`high` → 200,000) replaced the model's real window, which
    the chat handler uses as its history budget. `registerModels()` now keeps a
    positive registry figure and lets a row fill only a zero. A model only the
    matrix knows keeps its own row's figures, and an edit to that row,
    clearing included, takes effect on the next hydrate. See **Changed** for what this
    takes away from operators.
  - A model only the matrix knows (a dated snapshot id such as
    `gpt-4o-mini-2024-07-18`, a discovered model) was costed at \$0 on the chat
    path and in the evaluation worker: neither ever loaded the matrix into the
    registry. `getProvider`, `resolveAgentProviderAndModel`, `runLlmCall`,
    keyword enrichment, the cleanup page's context window and the retroactive
    execution review now do: one query a minute (every 10 s while it fails,
    once one has landed). An OpenRouter refresh no longer
    drops the matrix's models until the next hydrate.
  - A turn with no price (a model the registry still does not know, or a
    matrix row whose cost is null) was stored at \$0 exactly like a free one,
    and a null-cost row did not even log the "unknown model" warning.
    `logCost` now stamps `metadata.pricing = 'unknown'` on the `AiCostLog`
    row (not on a local turn). An explicit cost of 0 is still a free model.
- **The SMS / WhatsApp inbound-reply template sends its reply** (t-770). Its
  `send_reply` step is a `tool_call`, and `tool_call` was the one step type
  that did not interpolate its config, so `{{trigger.conversationId}}` and
  `{{respond_to_inbound.output}}` reached `send_message_to_channel` as literal
  text and every reply failed with `conversation_not_found`. See **Changed**.
- **An embed widget visitor's first message now starts a conversation**
  (#705, t-765). It failed before any reply on every install: the handler
  wrote the anonymous `embed_<hash>` visitor id into `AiConversation.userId`,
  a foreign key to `User`. A visitor is deliberately not a `User` (owner
  ruling), so they stay out of the user lists and every user's export and
  erasure. A visitor's conversation now has no `userId`; the new nullable
  **`AiConversation.embedVisitorId`** column (migration
  `20261006120000_embed_visitor_conversations`) owns it, and continuing a
  conversation matches on it. A CHECK constraint,
  `ai_conversation_owner_exclusive` (migration
  `20261006130000_conversation_owner_exclusive`, drift probe A9), keeps a row
  from carrying both. The per-user conversation cap does not apply to a
  visitor (owner ruling): a visitor cannot archive conversations and shares an
  identity behind a NAT. Every built-in tool that would write the visitor id
  into a user key now decides explicitly: `read_user_memory`,
  `write_user_memory`, `add_provider_models` and `send_message_to_channel`
  refuse a visitor with `anonymous_visitor`, and `run_workflow` runs the
  sub-workflow unowned, as a scheduled run does (the document-cleanup tools
  already refuse an embed conversation before writing anything). An embed
  turn's cost rows are now written, unattributed. The `conversation.started`,
  `message.created` and `capability.refused_not_advertised` hook events and the
  `conversation_escalated` webhook name a visitor as `embedVisitorId`, with
  `userId: null`; the `budget_exceeded` webhook names them as `embedVisitorId`
  with no `actorUserId`; and the guard-events seam's `GuardEventContext` gains
  an optional **`embedVisitorId`**, set for a visitor (whose `userId` there is
  still the visitor id). Engagement analytics count each visitor as their own
  participant. When the server no longer recognises a conversation as the
  visitor's (their IP changed), the widget starts afresh as New chat does and
  hands back the message and attachments they just sent. The widget also could not send a message from a
  partner site at all: `proxy.ts`'s CSRF origin check refused every
  cross-origin POST. The embed routes and the embed approval routes, which
  authenticate with a token rather than a cookie and check their own origin
  allowlist, are now exempt (`CROSS_ORIGIN_TOKEN_ROUTES`). **For a fork:** a
  feature that writes a caller's id into a `User` foreign key must check
  `isEmbedUserId` (`lib/embed/auth.ts`) first, and decide what a visitor gets.
- **At `multi`, a person's data export holds their rows from every org**
  (§107 t-748). `exportUserData()` read inside whatever org the caller had
  entered, so the self-service and admin exports returned only the session's
  active org's conversations, memories and executions, and an admin API key's
  export threw. At `multi` it now reads, one source at a time, as the audited
  system scope. A fork's hook and collector change with it; see **Changed**.
- **An evaluation run where every case errored is now `failed`, not `completed`**
  (#801). A run with no scored result (no provider configured, a provider
  outage) used to look the same as a clean one, so a fork polling run `status`
  for `completed` read an empty evaluation as a result. It now ends `failed`
  with `summary.note = 'all_cases_failed'`, `summary.casesFailed` and
  `summary.dominantErrorCode`; a run where only some cases failed stays
  `completed`. The experiment compare page no longer reports a failed or
  cancelled variant run as still queued.
- **At `multi`, the models matrix, a provider's model list and the
  capabilities pages no longer call a shared model or capability unused while
  another org uses it** (§107 t-752). They counted only the entered org, so
  from the install org the matrix offered to delete a model another org's
  agents relied on.
  - Their counts, "has agent" filters, sort and the matrix's delete-disabled
    state now add other orgs' agents (the new fields under Added).
  - So do the capability page's "used by" card and quarantine blast radius,
    and the capabilities list's delete warning.
  - On these pages other orgs' rows are counted with `groupBy`, never read.
    With no org entered (an admin API key) nothing is the caller's, so every
    agent is in the count.
  - The workflow-pin check reads only workflows whose JSON could pin the
    model, and the knowledge-tag check makes three queries instead of five.

- **Backup import no longer overwrites a system workflow** (t-729). The
  provider-model audit (`tpl-provider-model-audit`, `isSystem: true`) was
  exported in every bundle and versioned over on import, so restoring an older
  bundle republished its stale definition and could deactivate the workflow,
  which PATCH refuses. The export now leaves system workflows out, as it does
  system agents and capabilities. The import skips one by slug, using the new
  `SYSTEM_WORKFLOW_SLUGS` / `isSystemWorkflowSlug()` in
  `lib/orchestration/workflows/template-catalogue.ts`, or by an existing row's
  `isSystem` flag, and reports the skip. A bundle exported before this fix
  still carries the audit workflow; importing it reports the skip whether or
  not the target has that row. A fork's own seeded system workflow is covered
  by the row flag wherever the importing org can see the row (at `multi`, a
  row in another org is invisible, and the import fails on the slug as any
  cross-org slug collision does today). The export leaves out the
  same two, so a bundle no longer carries a row the import would refuse.
  **Cost:** an admin's own edits to a system workflow are no longer in the
  backup, so a restore to a fresh install brings back the seed's version.
  **If you restored an older bundle before this fix**, check that the
  provider-model audit workflow is active and is not marked as a template,
  since that restore could have changed either. PATCH accepts `isActive: true`,
  so an inactive one can be re-activated through the API. It refuses any
  template-status change on a system workflow, and the seed resets that only when
  `010-model-auditor` or the audit template it hashes changes, so a wrongly-set flag needs a direct
  database update.

- **An org export at `multi` now holds the exported org's data** (t-735).
  `exportOrgData()` read its sources as whichever org the caller was in. The
  admin route's guard enters the admin's own active org, so exporting any
  other org gave a bundle whose tenant sections were all empty, with no
  error. With an admin API key, which enters no org, it threw. It now reads
  every source inside `runAsOrg(orgId)`. Nothing changes at `single`.
  The export also reads its sources one at a time now, not all 42 at once,
  so at `multi` a large org's reads don't queue behind the connection pool
  and time out. `eraseOrg()` needed no change. The two-org smoke now erases
  an org holding knowledge documents, from inside another org and from no
  org, and checks that afterwards no tenant-owned table holds a row carrying
  that org (a cost row stays, with its org cleared, by design) (t-730).

- **Save as template works at `multi` when another org holds the slug**
  (t-728). `AiWorkflow.slug` is unique across the install, but the slug loop
  in `POST /api/v1/admin/orchestration/workflows/:id/save-as-template` read
  through the org's isolation policy. It called a slug free that another org
  held, and the create was refused with a 400 "please try again" that could
  never succeed. It now picks the slug with the new `findFreeWorkflowSlug()`
  in `lib/orchestration/workflows/slug-availability.ts`, which checks every
  org under the system scope and returns only the free slug. The slug is also
  cut to 100 characters (`WORKFLOW_SLUG_MAX_LENGTH`), the cap the workflow
  API validates against. A longer one was saved, and every later save from
  the builder then failed validation. That could happen at `single` too,
  for example by saving a template of a template. `isWorkflowSlugTaken()` in
  the same module is for the backup importer, which still fails to import a
  slug another org holds until t-738 moves it onto this check.

- **Deleting global config at `multi` now counts every org's usage**
  (t-731). Providers, provider models, knowledge tags and agent profiles are
  shared by every org, but the in-use checks counted through the caller's
  org only. So `DELETE /providers/:id?permanent=true`,
  `DELETE /provider-models/:id` and `DELETE /knowledge/tags/:id` could remove
  something another org's agents or workflows still used. An agent profile's
  `agentCount` (list) and `detachedAgentCount` (delete) were short too. The
  checks now go through the new `lib/orchestration/admin/global-config-usage.ts`
  (`providerUsage`, `providerModelUsage`, `knowledgeTagUsage`,
  `agentProfileUsage`, `knowledgeTagCounts`), which counts under the system
  scope at `multi`. A refusal names only the caller's own rows. Other orgs'
  usage is a count, in the new `otherOrgAgentCount` / `otherOrgWorkflowCount`
  / `otherOrgDocumentCount` details fields and in the message. A forced tag
  delete, which strips the tag from every org's documents, is now told how
  many of them are another org's first. The read surfaces count every org
  too:
  - the tag list's `documentCount` / `agentCount`, so "unused" and the bulk
    delete mean unused by any org;
  - `GET /knowledge/tags/:id` and `GET /agent-profiles/:id`, which add
    `otherOrgDocumentCount` / `otherOrgAgentCount` beside the caller's own
    lists.

  The tag-delete dialog, the tag drill-down, the model-delete dialog and the
  profile edit form show those counts. The model check now also counts a
  model pinned through a `supervisor` step, which it used to miss even at
  `single`. Not yet moved: the provider-models matrix list and
  `GET /providers/:id/models` still count the caller's org (t-751, which
  also makes shared settings editable only from the install org). Nothing
  else changes at `single`.

- **`npm run test:changed:coverage` now holds each changed file to 80%, as
  documented** (t-749). It passed `--coverage.thresholds.perFile=true`, which
  vitest's CLI reads as the string `"true"`, so per-file mode never switched on
  and the floor applied to the **average** of the changed files. A file at 75%
  branches passed beside a well-covered one. It now passes the bare flag. The
  self-test checks the parsed value with vitest's `parseCLI`, and an integration
  test runs a real vitest over a thin file and a well-covered one. **Fork
  note:** a PR whose changed files only cleared 80% on average now fails
  `/pre-pr`, which is what the gate always claimed to do. The failure names the
  file.

### Security

- **The Prisma CLI's `mysql2` is forced to `^3.23.1`** (t-781), for
  GHSA-3f6p-5ww8-9rcr (high) and GHSA-rgwj-5xj2-c3m3 (medium). `prisma` 7.10 pins
  `mysql2` to exactly 3.15.3 and only uses it to connect to a MySQL server, which
  a Postgres install never does. The fix is a scoped `overrides` entry
  (`prisma` → `mysql2`) in `package.json`, with its removal condition in
  `overrideReasons`; a fork's own `mysql2` dependency is not affected. A fork
  that keeps its own `overrides` should merge the entry rather than drop it.
- **Client error reports and Sentry events no longer carry the page URL's
  query string, fragment or credential-shaped path segments** (#952). The
  global client error handler (`lib/errors/handler.ts`) sent
  `window.location.href` as `extra.url`; it now sends the collapsed pathname
  as **`extra.path`** (update any Sentry saved search or alert on `extra.url`),
  and scrubs URLs in its context and in the error it reports.
  `lib/errors/sentry.ts` registers a new `scrubSentryEvent` on Sentry's
  global scope (client: `initErrorTracking()`; Node server: `instrumentation.ts`),
  so error and transaction events, their breadcrumbs and stack frames are
  scrubbed from then on without a fork change. **Forks with Sentry on should add
  `beforeSendSpan: scrubSentrySpan`** to each `Sentry.init` (spans are
  streamed past event processors in `@sentry/nextjs` 11), and
  `beforeSend: scrubSentryEvent` to `instrumentation-client.ts` (the client
  registration runs after hydration, so load-time errors would miss it) and
  `sentry.edge.config.ts`. New helpers
  `scrubUrl()`, `scrubUrlsInText()`, `scrubUrlsDeep()` and
  `scrubUrlsInError()` live in `lib/logging/redact-path.ts`. See
  [`sentry-setup.md`](./.context/monitoring/sentry-setup.md#page-urls).
- **The `api-key` and `embed-token` rate-limit key strategies key on a
  verified credential** (#701). Both built the bucket from the header value
  as presented, so a caller could open a new bucket per request and the cap
  never engaged. The middleware now looks the presented key or token up
  (`lib/security/rate-limit-credentials.ts`, cached 60s per verified
  credential) and keys on the stored row's id; a value that names no live
  credential gets the IP bucket. Lookups of unverified values are capped by a
  separate per-IP lookup budget (30/min). The proxy now parses
  `Authorization` exactly as the routes do (case-sensitive `Bearer `). A
  fork rule using either strategy (via `registerRateLimitRule()`) gets the
  same behaviour, and the identifier segment changes from the raw value to
  `key:sk:<id>` / `key:mcp:<id>` / `embed:<id>:<ip>`. The embed chat
  stream's per-flow `embedChatLimiter` now runs after the token is resolved
  and keys on the visitor id derived from the token row, not the raw header.
  `API_KEY_PREFIX` (`lib/auth/api-keys.ts`) and `MCP_API_KEY_PREFIX`
  (`lib/orchestration/mcp/auth.ts`) are exported.

- **`send_message_to_channel` sends only within the conversation being
  handled** (t-770). It sent on whatever `conversationId` its caller passed, so
  a model steered by the person chatting, by an inbound message or by content
  an MCP client was reading, or the starter of a workflow run (a model calling
  `run_workflow` included), could have the operator's number message anyone
  who had ever written to it, given that conversation's id. Now a workflow
  step, fixed (`tool_call`) or AI-driven (`agent_call`, the orchestrator),
  sends only on its run's new **`AiWorkflowExecution.replyConversationId`**
  (migration `20261006140000_execution_reply_conversation`, `onDelete:
  SetNull`), which the inbound route sets and the rerun route copies through
  the new `ExecuteOptions.replyConversationId` only when the admin asks, with
  the new `resendReply` (the re-run dialog's "Send the reply to the person
  again" checkbox), and only for a finished original, so a re-run never texts
  a real person on its own; an interactive chat only on
  its own conversation; an MCP client never. Anything else is refused with
  `conversation_not_permitted`, and logged, before the conversation is read.
  **For an operator:** a workflow that texted a thread other than the one it
  replies on (reminders, outreach), or an MCP client that sent outbound
  messages, now gets that refusal; deliberate outreach is not supported yet.
  **For a fork:** pass `replyConversationId` to `engine.execute()` only for a
  conversation the run is genuinely replying on, never one from a request or a
  model; it is what authorises the run to message that conversation.
- **Route log lines no longer carry a credential or an email from the
  request URL** (#685). The logger redacts by key name only, and the request
  context bound to every line a route logs held the URL verbatim, so a token
  in a path (`/api/v1/x/<token>`), or a token or searched-for email in a query
  string, reached stdout and the admin log buffer whatever the route's own
  log fields said.
  - **Breaking: `url` is removed** from what `getRequestContext()`,
    `getFullContext()` and `getRouteLogger()` bind. A fork that read or
    parsed `context.url` in its logs should use `endpoint` and `method`, and
    log any query parameter it needs explicitly.
  - `endpoint` (`getEndpointPath()`) now collapses id- and credential-shaped
    path segments to `[param]`: UUIDs, cuids, email addresses, JWTs, and 20+
    character hex, base64 or percent-encoded tokens; readable slugs stay
    (`collapseDynamicSegments()` / `loggablePath()` in
    `lib/logging/redact-path.ts`). Dashboards grouping on a resolved
    `endpoint` will see the collapsed form.
  - New: `getRouteLogger(request, { endpoint })` pins a route pattern,
    logged verbatim, for a dynamic segment the heuristic cannot recognise (a
    short token, a dotted or one-case secret).
    `DELETE /api/v1/admin/invitations/[email]` uses it.
  - The other server-side lines that logged a request path collapse it the same way:
    the proxy's `http_access` line (`LOG_HTTP_ACCESS=true`), which covers page
    routes such as a `/s/<token>` share link; the auth guards' `path` on
    their refusal and ownership lines; the auth catch-all's `authPath`
    (better-auth's `/reset-password/<token>`); and the rate-limit
    middleware's unknown-tier warning.

- **Outbound webhook and document URLs are no longer logged verbatim**
  (#953). Hook and webhook-subscription deliveries, the escalation webhook,
  the webhook create and test routes, the notification step and
  knowledge-base URL fetches logged the target URL as configured, so a
  credential carried in it (a Slack or Discord webhook path, a signed URL's
  query, userinfo) reached stdout and the admin log buffer. They now log
  `loggableUrl()` (new in `lib/logging/redact-path.ts`): origin plus the
  collapsed path, with userinfo, query and fragment dropped, and
  `[non-http-url]` for any other scheme. `describeFetchFailure()`
  (`lib/errors/fetch-error.ts`) now reduces any URL quoted in the error it
  describes, so a delivery's `error` field and stored `lastError` no longer
  carry one either, and a knowledge-base fetch error reaches the route's error
  log reduced. The outbound HTTP client's `HTTP request: sending` line
  collapses its `path`, and its `host_not_allowed` error, which reaches the
  model, carries the reduced URL. A path secret the
  `collapseDynamicSegments()` heuristic does not recognise (under 20
  characters, or containing `:`) is still kept.
  **Not covered:** the execution trace still shows a step's configured URL,
  in its `input` and in a `send_notification` step's `output.url`, as the
  workflow definition does; `output.url` keeps the working URL because later
  steps and resumed runs read it.

- **The logger redacts camelCase and kebab-case keys** (#951). Key matching
  lower-cased a key before looking for word boundaries, which erased the
  camelCase boundary, so `userPassword`, `accessToken`, `clientSecret`,
  `userEmail` and similar keys were written in the clear while `password` and
  `user_email` were redacted. Keys are now split into words at every
  non-letter and at camelCase and acronym boundaries, and a pattern matches a
  run of consecutive words; every key redacted before is still redacted.
  Production log fields that change from clear text to `[REDACTED]` /
  `[PII REDACTED]`:
  - the sign-up hook's `userEmail`, the OAuth invitation-mismatch line's
    `invitationEmail` and `oauthEmail`, and the invitation-delete route's
    `deletedByEmail`;
  - `sendEmail`'s recipients, now logged as `recipientEmail` instead of `to`
    on every send line, so invitation, contact and welcome mail no longer log
    the address in production;
  - `clientIP` on the inbound signature-failure and verification-handshake
    lines and the webhook-trigger execution line (IP is in the PII list; set
    `LOG_SANITIZE_PII=false` to keep it);
  - PostHog's debug `apiKeyPrefix`, and `apiKeyEnvVar` in the May 2026
    provider migration scripts' skip warnings.

- **`csvEscape` quotes a lone CR, so free text can no longer start a CSV
  record of its own** (#768). It quoted on comma, quote and LF only; a CR after
  the first character was emitted bare, a spreadsheet read it as a record break,
  and the text after it opened a new cell past the leading-trigger prefix. Both
  admin exports that use it are fixed for every free-text column:
  `/conversations/export` (message content, conversation title) and
  `/approvals/history` (notes, reason, workflow name, step label, approver
  name). A fork that wrapped `csvEscape` to quote CR can drop the wrapper.

- **A data export no longer hands the subject another person's contact-form
  messages** (#766). `exportUserData()` matched `ContactSubmission` with
  `mode: 'insensitive'`, which Prisma compiles to an unescaped `ILIKE`, so `_`
  or `%` in the subject's address matched other people's rows. It now matches
  exactly on the address trimmed and lower-cased, which is how the contact route
  stores it. A fork that copied the old `collectAppSubjectData()` example from
  `.context/privacy/data-export.md` into `lib/app/data-export.ts`, or used the
  same match anywhere else keyed by email, should change it the same way.

- **Erasing an account now deletes the contact-form messages sent from its
  address, and both erasure and export attribute those messages only to a
  verified address** (t-767). `ContactSubmission` has no FK to `User`, so the
  erasure cascade never reached it: `eraseUser()` reported success and left the
  person's name, address and messages behind, while the export already treated
  those rows as theirs. They are now deleted inside the erasure transaction,
  matched exactly on the account's stored address, trimmed and lower-cased,
  through `contactSubmissionsOf()`, the matcher the export also uses. The
  contact form proves nothing about who typed an address, so an account whose
  `emailVerified` is false now matches none of them: its erasure leaves them,
  and **its export no longer includes them** (it previously did, so with email
  verification off an account opened under someone else's address received
  their enquiries). Where verification is required (the production default)
  this affects only sign-ups that never verified; when one leaves messages
  behind, erasure logs a warning with the count so an operator can handle them
  by hand. A fork with its own table keyed by email needs the same step in an
  erasure hook's `scrubInTransaction`, and the same verified-only
  rule if a public form fills it; `.context/privacy/data-erasure.md` shows how.

- **The email-preview server's copy of Next is no longer in the `next/og`
  remote-code-execution range** (t-758). `@react-email/ui` (dev-only) pins
  `next` 16.3.3; a scoped `overrides` entry makes it use the app's own `next`,
  with its removal condition in `overrideReasons`. engine.io, undici,
  brace-expansion and fast-uri move to fixed versions in range. The highs
  `npm audit` still reports are pre-existing: Prisma 7.10's CLI pins
  `deepmerge-ts`, and `braces` (lint-only) has no fixed release. Prisma's
  `mysql2` pin is overridden by t-781, above.

## [0.13.0] — 2026-09-24

> **Alpha release.** Nineteenth tagged Sunrise release. **MINOR bump**. It
> carries three multi-tenancy features: org identity (§106), row and namespace
> isolation (§107), and tenant-aware jobs and caches (§108). It also removes the
> stateful MCP transport. Measured against `v0.12.1`: 20 PRs merged, no direct
> commits, two issues closed; the suite is 1,220 files and 24,767 tests.
>
> **`TENANCY_MODE=single` stays the default, and every tenancy entry below
> states its single-mode behaviour.** `multi` can now be switched on end to end;
> [`multi-tenancy.md`](./.context/architecture/multi-tenancy.md#enabling-it-end-to-end)
> gives the steps. The rest of the phase has not landed, so read
> [what you do not yet get](./.context/architecture/multi-tenancy.md#what-you-get-at-multi-and-what-you-do-not-yet)
> before turning it on. The system agents, for one, are still the install
> org's rows.
>
> ## What a fork has to do: merge it in two stages
>
> Six migrations. One of them, `20260919200000_tenant_owned_org_id`, adds
> `orgId` to 38 tables and backfills every existing row: 38 `UPDATE`s and 38
> new indexes. That rewrite is the one to schedule on a large database. To
> apply the identity half first, **merge in two stages, deploying each**.
> Staging is recommended, not required; a fork with small tables can take the
> tag in one merge.
>
> **Stage 1: merge commit `7d511506`** (#815, the end of §106). Name the SHA,
> not a branch. Make it a **merge commit, never a squash**. Then run `prisma
> migrate deploy` and deploy before starting stage 2. If you merge twice and
> deploy once, every migration runs together and the staging buys nothing.
> At this commit `lib/sunrise-version.ts` still reads `0.12.1`, which is an
> ancestor, so the fork-sync ancestry check passes. Stage 1 is the **§106
> entries below**. They carry these things to act on:
>
> - **Two migrations:** `20260917120000_org_identity` (the `Org` and
>   `OrgMembership` tables, the install org, a membership for every user,
>   nullable `orgId` on the four credential tables, and
>   `Session.activeOrgId`, which is also a better-auth session
>   `additionalField` now) and
>   `20260918120000_credential_org_backfill`. The second re-runs the first's
>   backfill; on a fork, where both run in one deploy, it updates nothing.
> - **A new seam row**, `lib/app/tenant-resolver.ts`, in
>   `tests/unit/lib/app/defaults.test.ts`. It ships empty.
> - **Docblock-only edits to `lib/app/authorization.ts`.** A fork that filled
>   that file keeps its code and takes the comment. If your policy compares
>   `resource.orgId === viewer.orgId`, guard the resource side: two
>   `undefined`s compare equal.
> - **Type changes a build finds:** `EmbedContext` and `McpAuthContext` require
>   `orgId`.
> - **One change a build does NOT find:** `runInvitedSignup` takes the
>   invitation as a second argument, and that argument defaults to `null`. So
>   a fork's own call with one argument still compiles and still passes the
>   `invite_only` gate. But the new user's org membership is then decided
>   without the invitation. An invited platform admin joins the install org as
>   `MEMBER`, not `OWNER`. An invitation naming another org is ignored. Pass
>   the invitation metadata at every call site you own.
> - **Test changes:** the role-literal guard now also polices `'OWNER'` and
>   `'MEMBER'`. `org-sources.test.ts` fails on any model of yours that carries
>   `orgId` until it has a disposition in `lib/privacy/org-sources.ts`.
> - **A dependency move:** `@better-auth/core` moves to `dependencies` at the
>   same pin.
>
> **Stage 2: merge `v0.13.0`.** It brings the other four migrations:
>
> - `tenant_owned_org_id`, the backfill above;
> - `org_isolation_policies`, which creates the RLS policies but does **not**
>   enable them;
> - `org_scoped_slugs`;
> - `remove_mcp_max_sessions_per_key`.
>
> And these, each of which announces itself:
>
> 1. **Three new always-run tests name your models.**
>    `model-classification.test.ts` fails on any model that neither carries
>    `orgId` nor sits on an allowlist. `policy-coverage.test.ts` fails on a
>    tenant-owned table without its `org_isolation` policy.
>    `org-scoped-slugs.test.ts` fails on a tenant-owned slug that is still a
>    global `@unique`. The fix for each is in the §107 entries; never delete
>    an allowlist row to pass.
> 2. **`where: { slug }` on `AiAgent`, `AiKnowledgeBase` or
>    `AiKnowledgeDocument` no longer type-checks.** Use `findFirst` inside an
>    org context, or `orgId_slug`.
> 3. **`prisma` is a `TenancyClient`.** Only a parameter annotated exactly
>    `PrismaClient` needs changing.
> 4. **The stateful MCP transport is gone.** The table under _Removed_ lists
>    every symbol, route and env var. `PATCH …/mcp/settings` is now strict: a
>    body carrying `maxSessionsPerKey`, or any unknown key, gets a 400.
> 5. **Retention's exported shapes moved.** `RetentionResult` and
>    `RetentionWindows` lose their audit-log fields.
>    `POST …/maintenance/tick` gains a ninth `backgroundTasks` name,
>    `auditLogRetention`.
> 6. **A test that mocks `@/lib/admin/logs`** must now return
>    `registerLogTenancy`.
> 7. **A docblock-only edit to `lib/app/db-drift.ts`**, handled the same way
>    as the `authorization.ts` edit in stage 1.
> 8. **Process-global state is now declared.** A fork that adds a module-level
>    cache to a platform file under `lib/` meets the
>    `lib/tenancy/process-state.ts` scanner test.
>
> Three new optional env vars, all needed only to enable `multi`:
> `MIGRATE_DATABASE_URL`, plus `TENANCY_APP_ROLE_PASSWORD` and
> `TENANCY_APP_ROLE` (defaults to `sunrise_app`) for `db:tenancy:role`. Delete `MCP_SESSION_MODE`
> wherever you set it.
>
> **Two behaviour changes at `single`, both corrections.**
> `AiApiKey.lastUsedAt` is now written; it had been `NULL` for every key. And
> `POST /api/v1/user/api-keys` refuses an `admin` key asked for while acting
> in any org but the install org.
>
> **Read the MCP entry under _Security_ even though the code is gone.** A fork
> still on 0.12.x that runs `MCP_SESSION_MODE=stateful` is exposed to a
> cross-key SSE hijack; the default (`stateless`) never was.

### Added

- **`runDetached(fn)` on `lib/tenancy/context.ts`** (multi-tenancy §108 t-715)
  — runs `fn` outside every tenant scope, for arming something whose lifetime
  is the **process's** from inside a request. An `AsyncLocalStorage` store is
  captured when `setInterval` is called, so a repeating timer armed inside
  `runAsOrg` carries that org for the life of the process: every line it logs
  is attributed to whichever org made the first request after boot, and at
  `multi` every query it makes is scoped to them. It has **no caller in the
  platform**: the one it was written for, `McpSessionManager`'s eviction sweep,
  went with the stateful MCP transport later in this same release (see
  `Removed`). It ships anyway, because the rule is the asset and the alternatives
  at a call site are both wrong — `runAsSystem` (an audited database bypass) or a
  re-derived `AsyncLocalStorage.exit`. **Use it only where the timer's
  work belongs to the process rather than to one org** — a timer belonging to
  one org's work (a lease heartbeat, a delivery retry, a `fetch` abort) must
  KEEP the context it was armed in, because its callback writes that org's rows.
  "Outlives the request" is not the test: a delivery retry does, and it still
  belongs to the org that armed it. Nor is this `runAsSystem`, which logs a
  reason on every entry and is the audited database bypass — a claim about what
  the code may read that arming a timer is not making.
- **`registerLogTenancy(bridge)` and the `LogTenancy` type on
  `lib/admin/logs.ts`** (multi-tenancy §108 t-714) — how the admin log buffer
  learns which org a line was produced in, and whether the install runs more
  than one. `lib/tenancy/context.ts` registers it at module scope; nothing else
  needs to call it. It exists as a registration rather than an import because
  `lib/admin/logs.ts` must reach no other module at runtime: the logger pulls
  it in with a literal `require` and is itself imported by client components,
  so an import here puts `lib/db/client.ts` — and `pg` — in the browser
  bundle. **Forks:** a test that does `vi.mock('@/lib/admin/logs', …)` must now
  return `registerLogTenancy`, or importing anything that loads the tenancy
  module throws.
- **Each org can set its own retention windows** (multi-tenancy §108 t-713).
  `PATCH /api/v1/admin/orgs/[id]` takes
  `settings: { retention: { … } }` — the five windows the tenant retention
  sweep reads (`webhookRetentionDays`, `webhookDlqRetentionDays`,
  `costLogRetentionDays`, `executionRetentionDays`, `evaluationRetentionDays`),
  each optional and nullable, stored on `Org.settings`. A key omitted inherits
  the global `AiOrchestrationSettings` window; `null` carries whatever `null`
  means for that column globally (keep forever, except
  `webhookDlqRetentionDays`, whose existing fallback is "use
  `webhookRetentionDays`"); `{ "retention": null }` or `{}` removes the slice.
  A slice is stored and returned in both tenancy modes but **applied at
  `multi` only** — no prune carries an `orgId`, so at `single`, where there are
  no policies, one org's window would reach every org's rows. The write refuses
  a slice whose **effective** cost-log window is shorter than the execution
  window it would inherit, `executionRetentionDays: null` included: executions
  kept for ever outlive every finite cost-log window, so keeping them needs
  `costLogRetentionDays: null` with it. The write replaces
  the `retention` key and preserves every other key in `settings`, which is a
  fork's. `auditLogRetentionDays` is deliberately not settable: it prunes a
  system table with no org. Both objects are strict, and an org's slice is
  refused when the cost-log window it sets undercuts the execution window it
  would inherit. Platform admin only until the org console (§111). Two new
  modules — `lib/tenancy/org-settings.ts` (the slice: its schema, the
  per-key read and the write-merge) and
  `lib/orchestration/retention-windows.ts` (`loadRetentionWindows`, the new
  `loadEffectiveRetentionWindows()`, `readRetentionWindows()` and
  `RETENTION_WINDOW_KEYS`, moved out of `lib/orchestration/retention.ts`,
  which re-exports them). `readRetentionWindows()` is `loadRetentionWindows()`
  without the swallow-on-error, for callers that must not read "I could not
  look" as "there is nothing to check". See
  `.context/orchestration/retention.md`.
- **A fork's recurring job declares whose rows it acts on** (multi-tenancy
  §108 t-711). `AppJob` (`lib/orchestration/maintenance/app-jobs.ts`, the
  `registerAppJob` seam) gains an optional `scope?: JobScope` —
  `'per-org' | { system: string }`, the type re-exported from the same
  module, with `DEFAULT_APP_JOB_SCOPE = 'per-org'`. A per-org job runs once
  per active org inside that org's tenant context (its Prisma calls see and
  stamp that org's rows only; at `multi` the row-level policies enforce it);
  a system job runs once under the audited bypass with the stated reason
  logged. Additive: a registration with no `scope` is per-org, which on a
  single-tenant install is the install org — today's behaviour, now
  explicit. `lib/app/jobs.ts` is unchanged.
- **A CI job drives the platform as two orgs and proves neither can see the
  other** (multi-tenancy §107 t-709). `smoke-multi` in `ci.yml` runs the
  operator's sequence on a fresh pgvector container — migrate and seed as
  the owner, `db:tenancy:role --create`, `db:tenancy:enable`, the drift
  check at `TENANCY_MODE=multi` as the restricted role (93 probes) — then
  the new `npm run smoke:tenancy-isolation`
  (`scripts/smoke/tenancy-isolation.ts`, throwaway databases only) as that
  role: two orgs with equivalent rows, and as one org every read path —
  vector search, cost reports, conversation semantic search, the message
  embedder's raw `INSERT`, relation reach from a global root, `forEachOrg`,
  the credential resolvers and the inbound route called as nobody — answers
  its own rows and none of the other's. `smoke:tenancy` now also asserts at
  `single` that RLS is neither enabled nor forced on any tenant-owned table.
  New on `lib/tenancy/context.ts`: **`runAsCredentialLookup(credential, fn)`**
  — the null-org system scope for the one read that learns which org a
  credential belongs to, logged at debug; `resolveApiKey`,
  `resolveEmbedToken` and `authenticateMcpRequest` run their lookup (and the
  `lastUsedAt` touch) inside it, which closes the known gap where every
  credential-authenticated request threw at `multi`, and the inbound and
  approval routes use it in place of `runAsSystem`. One behaviour change
  rides along: `AiApiKey.lastUsedAt` is now actually written on every
  `sk_` request — the previous `void prisma.aiApiKey.update(…)` never ran,
  a `PrismaPromise` being lazy until awaited, so the column has been `NULL`
  for every key since it was added; a failed touch is logged at warn. The conversation
  semantic-search SQL moved from the admin route into
  `lib/orchestration/chat/conversation-semantic-search.ts`
  (`searchConversationEmbeddings`) so the harness drives the statement
  itself; the route's behaviour is unchanged.

- **Isolation policies ship dormant with the schema, and one command turns
  them on or off** (multi-tenancy §107, the database half of row isolation).
  One raw-SQL migration, `20260920120000_org_isolation_policies`, creates an
  `org_isolation` policy on every tenant-owned table (42) — `USING` and
  `WITH CHECK` both `"orgId" = NULLIF(current_setting('app.current_org',
  true), '')` behind the bypass arm `current_setting('app.bypass_rls', true) =
  'on'` — **without** enabling RLS, so a `migrate deploy` carries them while a
  single-tenant install pays nothing. New commands: `npm run
  db:tenancy:enable` (refuses if any table lacks its policy; backfills `NULL`
  `orgId` to the install org — a platform `admin` API key excepted, its `NULL`
  being the point, and `AiCostLog` skipped, a detached row being no org's — then `ENABLE` + `FORCE ROW LEVEL SECURITY` on every
  tenant-owned table — derived from the generated client, no list) and `db:tenancy:disable` (`DISABLE` +
  `NO FORCE`, both flags), each idempotent by reading `pg_class` and
  refusing to report success until the flags read back; `npm run
  db:tenancy:role -- --create|--drop` for the required `LOGIN NOBYPASSRLS`
  app role (`TENANCY_APP_ROLE`, password only via
  `TENANCY_APP_ROLE_PASSWORD`, sent as a locally computed SCRAM-SHA-256
  verifier) with its grants and default privileges — nothing on
  `_prisma_migrations` — refusing to touch a superuser, a `BYPASSRLS` role,
  a table owner or the connecting role, and revoking before dropping (Neon
  refuses `DROP OWNED BY`). `prisma/seed.ts` prefers the same owner DSN and
  now runs through the tenancy chokepoint as the install org (`SeedContext.prisma`
  is the extended client), so every seeded tenant-owned row is stamped;
  the raw `INSERT`s that write tenant-owned rows (message embeddings,
  knowledge chunks from the seeder, the document manager and the two dev
  scripts) read `orgId` off the parent row in the same statement. A blank
  `MIGRATE_DATABASE_URL` is unset in every reader, `lib/env.ts` included. New optional env
  var **`MIGRATE_DATABASE_URL`** — the owner DSN `prisma.config.ts` and the
  `db:tenancy:*` scripts prefer over `DATABASE_URL`, because a table's owner
  (and any `BYPASSRLS` role, Neon's `neondb_owner` included) is never
  subject to the policies. `npm run db:drift-check` gains a derived T-series:
  `tenancyDriftProbes()` (new export on `lib/db/drift-probes.ts`) yields one
  `policyExists` probe per tenant-owned table always and an
  enabled-and-forced probe per table at `TENANCY_MODE=multi` (9 + 42 probes
  at `single`, 9 + 84 at `multi`); the script now runs under `runAsSystem`.
  New `lib/tenancy/isolation.ts` (side-effect-free): `orgIsolationPolicySql`,
  `planRlsSwitch`, `runTenancySwitch`. **Fork note:** a new
  `tests/unit/lib/tenancy/policy-coverage.test.ts` fails naming any
  tenant-owned table — yours included — without exactly one `org_isolation`
  policy in the migrations (append `orgIsolationPolicySql('<table>')` to a new
  migration), and any non-tenant table carrying one. Behaviour at
  `TENANCY_MODE=single` is unchanged: the policies are inert until enabled.
  Docs: new `.context/tenancy/isolation.md`.
- **Every tenant-owned row knows its org** (multi-tenancy §107, first
  schema task). One migration, `20260919200000_tenant_owned_org_id`, adds a
  nullable `orgId` + `org Org? @relation(onDelete: Cascade)` (`SetNull` on
  `AiCostLog`, a billing record) + `@@index` to
  the 38 tenant-owned published models that did not yet carry one — every
  agent, conversation, message, knowledge, workflow, evaluation, experiment,
  webhook and cost row, child tables included (no join-based policies; the
  column is what everything derives from) — and backfills every existing row
  to the install org. `NOT NULL` is a later staged migration. `Org` gains a
  back-relation per model. New `lib/tenancy/classification.ts`:
  `SYSTEM_MODELS`, `GLOBAL_CONFIG_MODELS`, `classifyModels()` and
  `tenantOwnedModels(prisma)` (model → table, derived from the client it is
  given at runtime — the roster the row-isolation policies, drift probes and
  enable script will read). Every one of the 38 has a disposition in
  `lib/privacy/org-sources.ts` (36 `export` — withholding the signing secrets on
  `AiWebhookSubscription` and `AiWorkflowTrigger`, an execution's `leaseToken`,
  and an event hook's secret and custom header values via `toSafeHook`;
  `AiMessageEmbedding` and `AiWorkflowExecutionLeaseEvent` excluded with
  reasons), so an org export now carries 42 sections. **Fork note:** a new
  `tests/unit/lib/tenancy/model-classification.test.ts` fails by name on any
  model — yours included — that neither carries `orgId` nor sits on an
  allowlist; add the column (the shape is in
  `.context/tenancy/identity.md`) or classify it deliberately, never by
  deleting from an allowlist. Behaviour at `TENANCY_MODE=single` is
  unchanged. The data-layer chokepoint (under _Changed_) stamps the column
  on every create; a row created between this migration and that stamping
  carries `NULL`, which the org export treats as the install org's at
  `single` and strictly at `multi`, where `db:tenancy:enable` will backfill
  before enforcing.
- **Every install has an org, and every user belongs to one** (multi-tenancy
  §106, first task). Two published model interfaces in a new
  `prisma/schema/tenancy.prisma`: `Org` (`slug`, `name`, `status`
  `ACTIVE|SUSPENDED`, `settings`) and `OrgMembership` (`role`
  `OWNER|ADMIN|MEMBER`, unique on `(orgId, userId)`, both FKs cascade), with
  the client-safe vocabulary in `lib/tenancy/roles.ts` (`ORG_ROLES`,
  `orgAdministers()`) and the install org's fixed identity in
  `lib/tenancy/constants.ts` (`INSTALL_ORG_ID`). One migration,
  `20260917120000_org_identity`, creates the tables, inserts the install org,
  makes every existing user a member — a real platform admin as `OWNER`,
  everyone else (the SERVICE config-owner included) as `MEMBER` — and adds a
  nullable, backfilled `orgId` to `AiApiKey`, `AiAgentEmbedToken`,
  `AiAgentInviteToken` and `McpApiKey` (an `admin`-scoped API key stays
  `NULL`: it is a platform credential) plus `Session.activeOrgId`, wired by
  the next bullet.
  `userCreateAfterHook` gives every later user a membership (non-blocking,
  logged at error on failure; the session path self-heals it in t-670), and
  the `001-system-owner` seed gives the config-owner one on a fresh install.
  `OrgMembership` is an `export` source and `Org` an `attribution` source in
  `SUBJECT_DATA_SOURCES`; `npm run smoke:tenancy` proves the invariant against
  a real database. Behaviour at `TENANCY_MODE=single` is unchanged (the
  third bullet below says how the guards and the policy read these rows
  without changing a single-tenant answer). Fork note: the role-literal guard
  (`tests/unit/auth-role-literals.test.ts`) now also polices `'OWNER'` /
  `'MEMBER'` outside `lib/tenancy/roles.ts`; the org-role enum is closed —
  product tiers belong beneath the org, on your side of the FK. Guide:
  [`.context/tenancy/identity.md`](./.context/tenancy/identity.md).
- **A session knows which org it acts in, a user can switch between theirs,
  and an invitation can name one** (multi-tenancy §106, second task).
  `Session.activeOrgId` is now a better-auth session `additionalField`
  (`input: false` — server-written only; the public `/update-session`
  refuses it) chosen by a new `sessionCreateBeforeHook` at every sign-in: the
  user's only org, else the install org if they belong to it, else the most
  recently joined — and a user with **no membership at all** is given the
  install-org default right there (the self-heal t-669 promised). It reaches
  `AuthSession.session` (`lib/auth/guards.ts`, optional so hand-built
  sessions still compile), the inferred server type, and `useSession()` on the
  client. New endpoint `POST /api/v1/orgs/switch` `{ orgId }` (`API.ORGS.SWITCH`)
  verifies membership, writes the row and re-issues the cookie cache; API-key
  callers are refused. `invitationMetadataSchema` gains optional `orgId` /
  `orgRole` and `POST /api/v1/users/invite` accepts both (the org must exist
  and be active; the authorization policy is asked `canAdminister` about it —
  platform admins only today, since `withAdminAuth` admits nobody else). The membership a new user
  gets is one function, `membershipForNewUser(user, invitation)` in
  `lib/tenancy/membership.ts`: the install org by the role rule on the role
  the invitation **grants** (so an invited platform ADMIN now owns the install
  org — the gap t-669 documented), or the named org with its `orgRole`, where
  **the first member of a new org is its `OWNER`**. `runInvitedSignup` takes
  the invitation as a second argument. `@better-auth/core` moves from
  devDependencies to dependencies (same exact pin): the hooks share the
  membership through its request state (`lib/auth/pending-signup.ts`).
  Behaviour at `TENANCY_MODE=single` is unchanged: with one org and no
  invitation metadata every session flow writes the same rows plus one
  populated column, and every pending invitation round-trips as before.
- **A request knows which org it is acting for, and the admin decision can
  read it** (multi-tenancy §106, third task — the gating PR for the phase).
  Three additions to the public surface:
  - **The tenant context** — `lib/tenancy/context.ts`: `getTenantContext()`,
    `requireTenantContext()` (throws at `multi` when nothing entered a
    context; answers the install org, marked `implicit`, at `single`),
    `runAsOrg(orgId, fn)`, `runAsSystem(reason, fn)` (logged) and
    `forEachOrg(fn)` (one scope per active org, sequential; uncalled in core
    until §108). Both guards enter it for every request they admit — from
    `session.activeOrgId`, the API key's org, or the resolver header below —
    verifying membership and org status wherever a non-install org is named
    (a refusal is a 403 that names nothing), and run the handler inside it.
    The guard-less webhook trigger enters its key's org the same way. An
    `admin`-scoped key is a platform credential and enters none.
    `getRequestContext()` / `getFullContext()` now carry `orgId` (a new
    `LogContext` field) inside a scope.
  - **A new fork seam**, `lib/app/tenant-resolver.ts` →
    `registerAppTenantResolver()`, wired by `proxy.ts` at module scope, and a
    new request-header contract: the proxy writes `x-sunrise-org` from the
    fork's resolver (`registerTenantResolver()` in `lib/tenancy/resolver.ts`,
    Web-standard only) and **strips any inbound copy** when there is no
    answer — the proxy is the header's sole writer, the visitor-id shape.
    Ships empty; `defaults.test.ts` and `fork-init-seams.test.ts` (registrar
    count 3→4, `proxy.ts` a consumer) enforce it.
  - **The policy reads the org.** `AuthorizationPrincipal` gains `orgId?` /
    `orgRole?` (filled by the guard — told, not sniffed) and the guards pass
    `{ org }` as `scope`. `DEFAULT_AUTHORIZATION_POLICY.canAdminister` grants
    an org `OWNER`/`ADMIN` a resource that carries **their** org, and
    `canRead`'s `'unattributed'` arm admits them to the `this-row` of one —
    answered before the once-per-kind diagnostic. A `null` resource, or one
    without an `orgId`, still grants nothing (platform-ops surfaces stay
    platform-only); the capability question stays platform-only until §107
    scopes ownerless reads by org. `resolveApiKey()` returns the key's
    `orgId` and `ownerAccountType` (optional in the type — a test double
    built before the org axis still compiles).

  Behaviour at `TENANCY_MODE=single` is unchanged, by construction and by
  sweep: the install org is entered with **no membership read** (its role is
  the platform role projected by the same rule the migration and the signup
  hook apply), no core route that predates the next bullet names an
  org-carrying resource so the org arm cannot fire on any of them, and
  `authorization-org.test.ts` asserts every principal × every question those
  routes can ask answers identically with and without org facts, on both
  policies. Fork note: a policy that compares `resource.orgId ===
  viewer.orgId` must guard the resource side — both `undefined` compares
  equal. Guide: [`.context/tenancy/context.md`](./.context/tenancy/context.md).
- **An org can be created, suspended, exported and erased, and its members
  managed, without touching its members' other orgs** (multi-tenancy §106,
  fourth task). Two documented API surfaces and two privacy entry points:
  - **The org API** ([`.context/api/org-endpoints.md`](./.context/api/org-endpoints.md)).
    Member view, `withAuth`: `GET /api/v1/orgs` (my memberships, marks the
    active one; like the switch it does **not** enter the session's org, so a
    member of a suspended org can still find the way out), `GET
    /api/v1/orgs/[id]` (any member), `GET/POST /api/v1/orgs/[id]/members` and
    `PATCH/DELETE /api/v1/orgs/[id]/members/[userId]` — admitted by the
    policy's org arm (the org's own `OWNER`/`ADMIN` **while acting in it**, or
    a platform admin; no role check in the routes), mutations browser-session
    only. Platform view, `withAdminAuth`: `GET/POST /api/v1/admin/orgs`,
    `GET/PATCH/DELETE /api/v1/admin/orgs/[id]` (rename, re-slug, suspend,
    reinstate; erase), `GET /api/v1/admin/orgs/[id]/export`. Constants under
    `API.ORGS` / `API.ADMIN`. The rules live once, in `lib/tenancy/lifecycle.ts`,
    and every refusal carries a `code`: the install org can be renamed but
    never suspended, re-slugged or deleted (`INSTALL_ORG_IMMUTABLE`); an org
    keeps at least one `OWNER` (`LAST_OWNER`); only an OWNER — or a platform
    admin — may grant `OWNER`, change an OWNER's role or remove an OWNER
    (`OWNER_STANDING`, so an ADMIN cannot take the org from their appointer);
    the install org's memberships follow the platform role and cannot be
    edited or removed through the members API (`INSTALL_ORG_MEMBERSHIP`);
    removing a member revokes their sessions acting in that org
    (`revokeUserSessions` gains an optional `activeOrgId` filter) and keeps
    the rest.
  - **The org arm is a session grant.** `DEFAULT_AUTHORIZATION_POLICY`'s
    org arm now refuses an `api-key` principal outright (t-671 admitted a
    key by the org role the entry projected onto it — at `single` that is
    the key OWNER's platform role, so a `chat` key minted by a platform admin
    would have read the install org's roster). A key's standing is its
    scopes; an `admin` key administers as before.
  - **The ruling on role drift (a):** the install org's `OWNER` set now
    _follows_ the platform-admin set — `PATCH /api/v1/users/[id]` with a
    `role` upserts the install-org membership to the rule's answer in the
    same transaction (`syncInstallMembershipRole`), so a demoted admin no
    longer keeps `OWNER`.
  - **`exportOrgData()`** (`lib/privacy/export-org.ts`) and the org manifest
    `ORG_DATA_SOURCES` / `ORG_EXCLUDED_SOURCES` (`lib/privacy/org-sources.ts`):
    the roster with member id/name/email, pending invitations into the org
    (tokens omitted), and the four credential kinds as attribution (hashes and
    scopes omitted). **Every model carrying an `orgId` column must be declared
    there** — `tests/unit/lib/privacy/org-sources.test.ts` parses the schema
    and fails until it is, the subject manifest's guard for an org subject;
    row isolation will meet it on every model it adds `orgId` to. Guide:
    [`.context/privacy/org-export.md`](./.context/privacy/org-export.md).
  - **`eraseOrg()`** (`lib/privacy/erase-org.ts`): one transaction deleting
    the pending invitations into the org, clearing `Session.activeOrgId` on
    every session still pointing at it, and the org row (memberships and
    credentials cascade). **Users are never deleted**; the install org is
    refused. Guide: [`.context/privacy/org-erasure.md`](./.context/privacy/org-erasure.md).

  Also: `ORG_STATUSES` / `OrgStatus` join `lib/tenancy/roles.ts`;
  `ORG_ID_SHAPE` is exported from `lib/tenancy/resolver.ts` and shared with
  the new `orgIdSchema`; `INVITATION_IDENTIFIER_PREFIX` is exported from
  `lib/utils/invitation-token.ts`. `npm run smoke:tenancy` now walks the whole
  lifecycle against a real database. Behaviour at `TENANCY_MODE=single` is
  unchanged: no existing endpoint changes its answer, and on the install org
  the org arm admits exactly the platform admins the platform check already
  admitted, because the install-org role is the platform role's projection and
  is now kept so.
- **A credential remembers the org it was minted in, and acts only there**
  (multi-tenancy §106, fifth and last task). The four long-lived credentials
  — API keys, embed tokens, agent invite tokens, MCP keys — gained an `orgId`
  column in the identity migration above that nothing wrote at mint; under tenancy each was a
  credential that worked everywhere. Now every mint writes the org the
  request was acting in (`orgForMint()` in `lib/tenancy/entry.ts`, one read
  of the tenant context, never a body field) and every resolution enters it:
  `resolveEmbedToken` and `authenticateMcpRequest` apply the read rule
  themselves (`resolveCredentialOrg()`, the org's status read with the row —
  **a suspended org's embed tokens and MCP keys are refused**, no extra
  query) and the six guard-less handlers under `app/api/v1/embed/**` and
  `app/api/v1/mcp` run inside `runAsOrg(orgId, …)` with `source:
  'embed-token' | 'mcp-key'`; an API key enters through the guards as
  before. An agent invite token is a gate the session passes through, not a
  credential that acts: new module `lib/orchestration/invite-tokens.ts`
  (`resolveInviteToken()`, `consumeInviteToken()`, `InviteTokenOutcome`) is
  the one implementation `POST /api/v1/chat/stream` and
  `POST /api/v1/chat/agents/[slug]/validate-token` share, comparing the
  token's org with the org the guard entered — a token from another org
  reads as one that does not exist. `orgOfColumn()` names the null-column
  rule once (install org at `single`, no org at `multi`). One data migration,
  `20260918120000_credential_org_backfill`, re-runs the identity migration's
  four backfill `UPDATE`s verbatim (a test holds them byte-equal) so the
  credentials minted between that migration and this one — `orgId = NULL`, read
  as the install org at `single`, refused at `multi` — are bound before any
  install switches modes; from here no mint writes a null org. Guides:
  [`.context/tenancy/identity.md`](./.context/tenancy/identity.md#credentials)
  and the org-binding sections of
  [`api-keys.md`](./.context/orchestration/api-keys.md#org-binding-106),
  [`embed.md`](./.context/orchestration/embed.md#org-binding-106),
  [`agent-visibility.md`](./.context/orchestration/agent-visibility.md#org-binding-106)
  and [`mcp.md`](./.context/orchestration/mcp.md#api-key-lifecycle).

### Removed

- **The stateful MCP transport, and every session-shaped surface with it**
  (§39 t-718). There is one MCP transport now and it holds nothing: every request
  stands alone, no `Mcp-Session-Id` is issued, one arriving is **ignored**, and
  `GET` / `DELETE /api/v1/mcp` answer `405` with `Allow: POST`.

  **Breaking, and the parts a fork has to act on:**

  | Gone                                                          | What to do                                                                 |
  | ------------------------------------------------------------- | -------------------------------------------------------------------------- |
  | `MCP_SESSION_MODE`                                             | delete it from every env file and deploy config; an unknown key is inert    |
  | `GET /api/v1/admin/orchestration/mcp/sessions`                 | nothing to list                                                            |
  | `DELETE /api/v1/admin/orchestration/mcp/sessions/:id`          | nothing to terminate                                                       |
  | `McpServerConfig.maxSessionsPerKey` (migration drops the column) | stop sending it to `PATCH …/mcp/settings` — the body is refused with a 400 naming the key, alone or alongside a live field |
  | `McpSession`, `McpLogLevel`, `MCP_LOG_LEVELS`, `McpLogLevelRank`, `JsonRpcNotification` on `types/mcp.ts` | drop the imports |
  | `JsonRpcErrorCode.SESSION_NOT_FOUND` (`-32002`) and `.STATELESS_UNSUPPORTED` (`-32005`) | nothing emits either |
  | `McpSessionManager`, `createEphemeralSession`, `McpResourceAudience`, `NotificationSink` | — |
  | `getMcpSessionManager()` from `@/lib/orchestration/mcp`        | —                                                                          |
  | `broadcastMcpToolsChanged`, `broadcastMcpResourcesChanged`, `broadcastMcpPromptsChanged`, `broadcastMcpResourceUpdated` | remove the calls; keep the `clearMcp*Cache()` beside them |
  | `lib/orchestration/mcp/resource-update-hooks.ts` (`notifyMcpAgentsChanged`, `notifyMcpWorkflowsChanged`, `notifyMcpKnowledgeChanged`) | remove the calls |
  | `lib/orchestration/mcp/log-emitter.ts` (`emitMcpLog`) and `progress-tracker.ts` (`createProgressReporter`, `extractProgressToken`) | a fork using `emitMcpLog` has no transport to send on |
  | `resources/subscribe`, `resources/unsubscribe`, `logging/setLevel` | an attempt now answers `METHOD_NOT_FOUND`                                |
  | the JSON-RPC envelope `GET /api/v1/mcp` used to return with its 405 | stop parsing that 405's body — it is now EMPTY. The stateless GET answered `405` with `{jsonrpc, error: {code: -32005, message}}`; a client or ops script doing `JSON.parse(await res.text())` on it now throws. Read the status and `Allow` instead |
  | `admin/orchestration/mcp/sessions` page, `mcp-sessions-list.tsx`, `API.ADMIN.ORCHESTRATION.MCP_SESSIONS` and `mcpSessionById` | — |

  **`PATCH /api/v1/admin/orchestration/mcp/settings` now rejects an unknown key**
  rather than stripping it (`updateMcpSettingsSchema` is `.strict()`). This is
  what makes the line above true: a plain `z.object` strips what it does not
  declare, so a settings form PATCHing the whole object got a 200 and lost the
  `maxSessionsPerKey` value with no signal — the removal announcing itself only in
  the one shape nobody sends (that key alone). Strict costs a fork one 400 at
  upgrade time and names the offending key; the same reasoning made §108 t-713's
  org retention slice strict. It also catches a typo in a field that IS settable,
  which used to be accepted and ignored.

  **`lib/api/sse.ts` is untouched.** Six non-MCP routes stream through it —
  `grep -rn "from '@/lib/api/sse'" app` is the list, rather than one copied here
  that would go stale. The SSE bridge was never MCP's.

  **Why now.** MCP revision
  [`2026-07-28`](https://modelcontextprotocol.io/specification/2026-07-28/changelog)
  removes protocol-level sessions, the session headers, the `initialize` handshake
  and the GET stream; tells a server to answer `405` for GET and DELETE and to
  **ignore** a legacy `Mcp-Session-Id`; and moves server-push to
  `subscriptions/listen`. Sunrise's default (`stateless`) was already most of that
  shape. The other mode could not be run — it threw at module scope on `VERCEL` or
  `AWS_LAMBDA_FUNCTION_NAME`, which is the platform's own deployment target, and
  it **refused** a current client outright, answering `400 Missing Mcp-Session-Id
  header` to a request that correctly sends none. Keeping it meant maintaining two
  transports where one was unusable and increasingly non-conforming.

  **Server-push is not replaced yet.** `subscriptions/listen` is a different
  design problem from the one that killed `stateful` — a long-lived stream on a
  function-per-request platform, rather than state shared across processes — and
  is tracked separately. Until it lands, an MCP client learns a list changed by
  asking again; the 5-minute registry caches are cleared on every admin mutation
  exactly as before, so the next `tools/list` is correct.
  [`mcp.md`](./.context/orchestration/mcp.md#one-transport-and-it-holds-nothing)
  carries the two decisions that survive the code: a push audience is decided by
  what CHANGED rather than by who is subscribed, and a session id is not a
  capability — the key is.

### Security

- **A cross-key MCP SSE hijack is fixed, and then the surface it was on is
  removed** (multi-tenancy §108 t-716, then §39 t-718 — both in this release).
  Read this one even though the code is gone, because **a fork still on 0.12.x or
  earlier is running it.**

  `GET /api/v1/mcp` attached the SSE notification listener and was the only verb
  not re-checking that the named session belonged to the authenticated key. A
  caller holding **any** valid MCP key could open the stream with another key's —
  at `multi`, another org's — `Mcp-Session-Id` and receive that session's
  `notifications/message`, `resources/updated` and `progress` pushes, while the
  rightful owner silently stopped receiving them, because the sink registry was
  keyed by session id and a second registration replaced the first. Polling that
  endpoint with someone else's session id also **refreshed** it, so a foreign
  caller could keep another org's session alive indefinitely.

  Reachable only under `MCP_SESSION_MODE=stateful`, which is not the default and
  throws on any platform announcing itself function-per-request. **If you run the
  default (`stateless`), you were never exposed.** If you run `stateful` on an
  older release, upgrade or switch to the default — in this release the mode, the
  `GET` stream and the whole session plane are removed, so there is no session for
  a caller to name.

### Changed

- **MCP sessions were scoped to the org whose key opened them, and are then gone
  entirely** (multi-tenancy §108 t-716, then §39 t-718 — both in this release).
  t-716 stamped `McpSession.orgId` from the tenant context, filtered the admin
  sessions list and the terminate route to the reading org, and made
  `broadcastMcpResourceUpdated` take a required audience. t-718 removes the
  transport all of that belonged to, so **nothing in that paragraph is a surface
  in this release** — it is recorded in `Removed` instead, as one story rather
  than a breaking change followed by a deletion.

  What it was fixing is still worth knowing if you run an older version at
  `multi` with `MCP_SESSION_MODE=stateful`: an org admin read every other org's
  session ids, `apiKeyId`s and activity times and could terminate any of them,
  and one org's agent edit told every other org that its agent list had changed.

- **The admin Logs page shows only the reading org's lines** (multi-tenancy
  §108 t-714). `LogEntry` (`types/admin.ts`) gains `orgId?: string | null`,
  stamped by `addLogEntry` from the tenant context, and `getLogEntries` —
  behind `GET /api/v1/admin/logs` — filters to the reader's org and counts
  `total` after that filter. The buffer itself is unchanged: one process-wide
  ring, scoped at the query. An entry produced outside any tenant scope (boot,
  a `runAsSystem` job, a request on a platform credential, which carries no org
  in either mode, or a timer armed through `runDetached`) is stamped `null`. **The scope rule applies at `multi`
  only**: at `single` the page shows the process's lines exactly as it always
  has, so a single-tenant install is unchanged. At `multi` an unstamped entry
  is visible only to a reader who is also outside an org, and an org admin
  never sees another org's lines —
  which they previously did, messages, `context` and `meta`, searchable. A
  platform operator has no cross-org view through this page until §111.
- **Both org reads now carry the org's settings** (multi-tenancy §108 t-713).
  `GET /api/v1/admin/orgs/[id]` returns the whole `Org.settings` column, and
  `createOrg` / `updateOrg` return it on `OrgRecord`. `GET /api/v1/orgs/[id]`
  gains `settings: { retention }` only — the validated slice, `null` when the
  org has set none — because that route is readable by every MEMBER and the
  platform cannot vouch for a key a fork keeps beside its own. An org's data
  export (`GET /api/v1/admin/orgs/[id]/export`) carries the column too, since
  it exports the org row whole — so a fork storing its own config in
  `Org.settings` now sees it there. The retention sweep's incoherent-windows
  warning now names the org it is about, and no longer reads
  `executionRetentionDays: null` as "nothing to couple to": executions kept for
  ever are the longest window, not an absent one.
- **The maintenance tick runs every platform job and the schedules sweep per
  org** (multi-tenancy §108 t-711). Every entry in `PLATFORM_JOBS` declares a
  `scope` (required); all eight existing tasks and `processDueSchedules` are
  `per-org`, run through `forEachOrg`; the idle-gate horizon read runs under
  `runAsSystem`. At `TENANCY_MODE=multi` the tick therefore does work again
  (before, every task threw `No tenant context` and nothing ran) and a tick
  fired from an admin's session no longer runs inside that admin's org. The
  published `backgroundTasks` list on `POST /api/v1/admin/orchestration/maintenance/tick`
  gains a ninth, appended name, **`auditLogRetention`**: the admin and MCP
  audit-log prunes move out of `enforceRetentionPolicies()` (now
  tenant-owned tables only, per org) into `enforceSystemRetentionPolicies()`
  (system scope, once), so `RetentionResult` loses `auditLogsDeleted` /
  `mcpAuditLogsDeleted` and `SystemRetentionResult` carries them; the exported
  `RetentionWindows` / `loadRetentionWindows()` lose `auditLogRetentionDays`
  with them, since the tenant sweep no longer reads that column.
  `POST /api/v1/admin/orchestration/schedules/tick` runs per org too and gains
  a `500 SCHEDULER_TICK_FAILED` for a sweep that failed in **every** org —
  with one org that case already answered 500 by propagating, and without it
  adding a second org would have turned the same total failure into a 200. At `multi`
  with more than one org, a per-org task's entry in the completion log line —
  and the route's `schedules` field — is the fold across orgs
  (`{ orgs, …summed counters, orgErrors? }`); a single-tenant install sees
  no change in shape.
- **Two orgs can each have an agent called `support`** (multi-tenancy §107
  t-708). `AiAgent`, `AiKnowledgeBase` and `AiKnowledgeDocument` — published
  model interfaces — move from `slug @unique` to `@@unique([orgId, slug])`
  (`20260921120000_org_scoped_slugs`; the generated compound key is
  `orgId_slug`). `AiWorkflow.slug` stays global: it is the unauthenticated
  `inbound/:channel/:slug` URL segment. **Breaking for a fork that keys a
  Prisma call on `where: { slug }` for one of the three** — the type no
  longer admits it; use `findFirst({ where: { slug } })` inside an org
  context (the tenancy context scopes it at `multi`, the same row at
  `single`), or `where: { orgId_slug: { orgId: requireOrgId(), slug } }`
  where the caller has the org (the seeds do; `requireOrgId()` is new on
  `lib/tenancy/context.ts`, refusing the system scope). The two partial
  uniques on the same tables that Prisma cannot model move with them, under
  their existing names: the ready-document dedupe becomes `(orgId,
  fileHash) WHERE status = 'ready'` and "one default knowledge base"
  becomes one per org — `getOrCreateDefaultKnowledgeBase()` now upserts
  the caller's org's default, and only the install org's keeps the fixed id
  `kb_default`. `npm run db:drift-check`'s A5 and A7 probes assert the new
  definitions (`indexExists` gains an optional `definitionContains`, the
  `constraintExists` shape). A new always-run guard,
  `tests/unit/lib/tenancy/org-scoped-slugs.test.ts`, fails naming any
  tenant-owned model whose slug is still a global `@unique`. The two routes
  whose credential is a signed token naming a row — the inbound trigger
  (`/api/v1/inbound/:channel/:slug`) and the HMAC approval routes — now read
  that row under `runAsSystem` and run inside `runAsOrg` with the new
  `TenantContextSource` values `inbound-trigger` and `approval-token`
  (`resolveCredentialOrg` accepts both); a workflow or execution whose org
  is suspended, or carries none at `multi`, is a 404. The smoke scripts run
  their `main` inside the install org.

- **A query runs only inside the org the request entered, and a forgotten
  path fails loud instead of reading wide** (multi-tenancy §107, the
  data-layer chokepoint). The tenancy seam's contract changes:
  `TENANCY_MODE=multi` no longer throws at import. The client
  `lib/db/client.ts` exports is now the base `PrismaClient` through
  `withTenancy()` (new `lib/db/tenancy-extension.ts`, a Prisma `$extends`):
  every create of a tenant-owned row — nested creates included, whatever the
  root model — is stamped with the org the request entered (the install org
  at `single` when nothing entered a context; as the scalar `orgId`, or as
  `org: { connect }` on a row in Prisma's checked form; never overwriting an
  explicit `orgId`; nothing under `runAsSystem`), and at `multi` every operation on a
  tenant-owned model, every raw op and every write under a context runs as
  `$transaction([set_config('app.current_org', <org>, true), op])` with one
  setter at the top of an interactive or batch `$transaction`, `runAsSystem`
  setting `app.bypass_rls` instead, and an operation that needs an org and has
  none throwing before any SQL; a read on a non-tenant model that reaches a
  tenant-owned one through a relation at any depth (`include` / `select` /
  `_count`, a relation filter or `orderBy`) is scoped the same way. `runAsOrg` / `runAsSystem` / `forEachOrg` now
  await their callback inside the scope, so a non-async callback returning a
  lazy `PrismaPromise` keeps its org. **Type note for forks:** `prisma` is
  typed `Omit<PrismaClient, '$on'>` (`TenancyClient`) — every call site,
  `Pick<PrismaClient, …>` default and `typeof prisma.x.y` compiles unchanged;
  only a parameter annotated exactly `PrismaClient` needs `TenancyClient`, and
  `$on` was never usable on an extended client. `tenantOwnedModels()` in
  `lib/tenancy/classification.ts` now takes the client (`tenantOwnedModels(prisma)`)
  so the module stays free of the client it helps build. Behaviour at
  `TENANCY_MODE=single` is unchanged apart from the stamped column — no
  `set_config` is ever issued there, proven through the real Prisma runtime on
  a recording adapter (`tests/unit/lib/db/tenancy-extension.test.ts`). `multi`
  is correct only with the policies enabled and a `NOBYPASSRLS` app role
  (§107's next task ships both).

- **Credential response shapes and resolver contexts carry `orgId`** (§106,
  with the bullet above). `POST`/`GET /api/v1/user/api-keys` (`null` for an
  `admin` key), `POST`/`GET …/agents/[id]/invite-tokens`, `POST`/`GET
  /api/v1/admin/orchestration/mcp/keys` and `POST …/mcp/keys/[id]/rotate`
  return the org each credential is bound to (the embed-token create already
  returned the whole row; its `orgId` is now written). `EmbedContext`
  (`lib/embed/auth.ts`) and `McpAuthContext` (`types/mcp.ts`) gain a
  required, non-null `orgId` — a fork constructing either by hand adds the
  field; both resolvers now return `null` for a credential whose org is
  suspended or, at `multi`, unbound. Two rules on `admin`-scoped API keys
  are now enforced rather than documented: `POST /api/v1/user/api-keys`
  stores an `admin` key with no org and refuses `admin` asked for while
  acting in any org but the install org (`400`, naming no org), and
  both guards refuse an API key that carries both `admin` and an org —
  `withAdminAuth` at its scope floor (any org-bound key, whatever its
  scopes), `withAuth` through `enterApiKeyOrg` (new refusal
  `bound-admin-key`) — so such a row is admitted nowhere;
  `lib/app/authorization.ts` says the rule now holds. And at `multi` a
  request acting in no org — an `admin` key — passes no invite-only gate:
  the token admits members of its org, and the refusal is logged with its
  own reason (`no-request-org`). Behaviour at `TENANCY_MODE=single` is
  unchanged for every honest row: an unbound or install-org credential
  resolves to the install org exactly as before.

### Fixed

- **Four process-global caches stopped mixing orgs** (multi-tenancy §108
  t-712). All four are behaviour changes at `TENANCY_MODE=multi` only; at
  `single` there is one org and none of them changes anything. The event-hook
  cache (`lib/orchestration/hooks/registry.ts`) was one process-wide
  `Map<eventType, CachedHook[]>` holding tenant-owned `AiEventHook` rows, so
  whichever org refreshed it had **its** hooks dispatched for every org for
  the next 60 seconds — org B's event POSTed its payload to org A's URL,
  signed with org A's secret, while B's own hooks never fired. It is now
  keyed by org; `invalidateHookCache()` still clears every partition, and at
  `multi` an `emitHookEvent` from a call stack that entered no org — or one
  running as the audited system scope, where the RLS bypass would otherwise
  fan a single event out to every org's webhook — logs and dispatches nothing
  rather than reading wide (at `single` the context is the install org, so
  nothing changes). And the MCP per-key rate-limit override
  cache (`lib/orchestration/mcp/protocol-handler.ts`) is keyed by API key id,
  which is unique across orgs — but it was *filled* inside whichever org's
  request triggered the refresh, and `McpApiKey` is tenant-owned, so every
  other org's `rateLimitOverride` was silently dropped for five minutes. The
  read now runs under the audited system scope, behind an in-flight latch and
  a failure backoff so a burst — or a failing database — cannot turn that
  audit line into noise. And the chat prompt-context
  cache (`lib/orchestration/chat/context-builder.ts`) keyed on
  `(type, id, userId)`, all three of which a request supplies — the built-in
  `pattern` type keys by a pattern *number* over tenant-owned
  `AiKnowledgeChunk` rows, and a fork's registered contributor is handed the
  caller's own `type`/`id` — so a user who belongs to two orgs could open
  `pattern:3` in one and, inside the 60-second TTL, be served that org's
  knowledge content in the other org's system prompt. The key now carries the
  org first, and a call under the audited system scope is refused outright
  rather than served a body merged from every org's rows.
  `invalidateContext` builds the same key, so call it inside the org whose
  entry you mean to drop. And the MCP system-agent cache
  (`lib/orchestration/mcp/tool-registry.ts`) resolved `mcp-system` by **slug**,
  which §107 t-708 made unique *per org* and therefore shared *across* them:
  under the bypass that lookup answers from an arbitrary org, so it now
  refuses the system scope rather than caching the answer under a sentinel.
  An install at `single` is unaffected by any of the
  four, and multi-tenancy remains the opt-in capability the
  playbook's
  [what you do not yet get](./.context/architecture/multi-tenancy.md#what-you-get-at-multi-and-what-you-do-not-yet)
  describes; the new
  [`lib/tenancy/process-state.ts`](./lib/tenancy/process-state.ts) manifest
  and its scanner test are what found them, and are what a fork editing a
  platform module under `lib/` will meet if it adds process-global state.

## [0.12.1] — 2026-09-17

> **Alpha release.** Eighteenth tagged Sunrise release. **PATCH bump** — one
> security fix and nothing else, cut from `main` at #804 so that it carries
> exactly that change. **Every fork should take it**: on any install with
> `SIGNUP_MODE=open` (the default), a sign-up request could choose its own
> platform role, and a signed-in user could promote themselves through
> `update-user`. The sign-up path was verified live before the fix. Until you
> have merged it, look for `user` rows with `role = 'ADMIN'` you did not
> create. The merge is one `input: false` line plus its comment block in
> `lib/auth/config.ts`, a test, and a matching note in
> `.context/auth/overview.md` — no migration, no dependency change, no
> public-surface addition.

### Security

- **A sign-up request can no longer choose its own role.** The `role` field on
  better-auth's user model was declared without `input: false`, and better-auth
  passes every declared additional field through from the request body unless a
  field says so — so on any install with `SIGNUP_MODE=open` (the default), an
  unauthenticated `POST /api/auth/sign-up/email` carrying `"role": "ADMIN"`
  created a platform admin, and any signed-in user could promote themselves
  the same way through `POST /api/auth/update-user`. The sign-up path was
  verified live before the fix; the update path is the same parser
  (`update-user.mjs:54`). The field is now `input: false`: on sign-up a body
  value is replaced by the default, on update a non-empty value is a `400 FIELD_NOT_ALLOWED`
  (Sunrise's only `updateUser` caller sends `{ image }` alone). The first-human
  bootstrap and invitation promotions are unaffected — they happen in the
  database hooks, which run after the input parse and whose return wins — as are
  `accept-invite` and the admin user PATCH, which write with Prisma directly.
  `tests/unit/lib/auth/config-role-input.test.ts` runs better-auth's own parser
  over the real options, with a control that removes the guard. **Every fork
  should take this release**; until then, check `user` rows with `role = 'ADMIN'`
  you did not create. Fork note: better-auth merges a plugin's `schema.user.fields`
  over `additionalFields`, so a fork enabling a plugin that declares `role`
  (better-auth's `admin` plugin does) must set `input: false` on the plugin's
  field too.

## [0.12.0] — 2026-09-16

> **Alpha release.** Seventeenth tagged Sunrise release. **MINOR bump** — the
> first two features of the multi-tenancy programme (tenancy groundwork and the
> authorization policy seam), Document Clean Up for knowledge documents, and the
> dependency sweep that cleared every open dependabot PR: better-auth 1.7.4 and
> vitest 5. Measured against `v0.11.2`: 45 PRs merged (12 of them dependabot) and
> 54 direct commits; 14 issues closed; the suite is 1,186 files and 24,089 tests.
>
> ## What a fork has to do
>
> **Nine migrations across five schema files.** Four of them —
> `20260531113833_add_document_cleanup_fields`, `20260601122127_add_document_edit_lock`,
> `20260601123924_add_document_revisions`, `20260601131930_add_document_pending_changes`
> — carry May/June names and sort *between* migrations your database applied
> months ago. `prisma migrate deploy` applies pending migrations whatever their
> names, and that is measured, not assumed: a database in exactly this state (five
> pending, four out of order) took all five cleanly and passed the drift probes.
> `20260915180000_drop_account_issuer` removes the column 0.11.1 added; if you
> already ran better-auth's own cleanup by hand it is a no-op (both statements are
> `IF EXISTS`). `20260905093659_drop_ai_agent_provider_default` is a single
> `DROP DEFAULT` with no data movement.
>
> **Five things can break your build or your callers, and each announces itself:**
>
> 1. **`Account.issuer` is gone** (better-auth 1.7.3 reverted the identity model
>    it existed for). A seed, smoke or importer of yours that writes `issuer` on
>    an `Account` row fails type-check at that line — delete the field. Do not
>    re-add the column; the parity test now fails on a required column better-auth
>    never writes.
> 2. **A new always-run test names every file that reads `AiWorkflowExecution`,
>    `AiConversation` or `AiMessage` outside the access helpers** — including
>    yours, the moment they exist. The merge goes red on each such file. Import
>    the helper if it is an admin surface; otherwise declare it in
>    `appOwnerlessSurfaceExceptions` in `lib/app/ci.ts`, with a reason.
> 3. **`hasRole()` / `requireRole()` take `UserRole`, not `string`.** A call
>    with a literal that was never a role used to compile and misbehave forever;
>    it is now a type error, and the error is the fix.
> 4. **`POST /api/v1/admin/orchestration/agents` requires `provider`.** An API
>    client or seed that relied on the `'anthropic'` default gets a 400.
> 5. **The five analytics query functions take the guard's session** as their
>    second argument, after the query — `getPopularTopics(query, session)`. A
>    direct caller of any of the five fails to compile until it passes one.
>
> **Three new seam rows** in `tests/unit/lib/app/defaults.test.ts` —
> `lib/app/authorization.ts`, `lib/app/llm-providers.ts`, `lib/app/ci.ts`. A fork
> that fills one fails that row; pin the new value rather than deleting the row,
> as the file's header says. **A rebrand-only fork that fills no seam and reads
> none of the three models directly has nothing to do beyond the migrations.**
>
> **Toolchain, if you run the suite:** vitest 5 on vite 8. A setup file of your
> own imports `@testing-library/jest-dom/vitest`, not the bare package (the bare
> entry no longer type-checks on 5 — 7,419 errors here). `clearMocks` now
> defaults to `true`; a test relying on call history from a previous test starts
> failing, which is the setting working. Vite 8 prints a loader-deprecation
> warning naming `lib/app/ci.ts` on every run — a notice, not a failure.
> `next dev` 16.3.5 writes an agent-rules block into `CLAUDE.md`; commit it.
>
> ## What the release is
>
> **The authorization decision is a seam.** `lib/auth/authorization.ts` ships a
> policy with three faces, `lib/app/authorization.ts` is where a fork replaces it,
> and the guards hand handlers the principal and a declared `ownership`. One
> vocabulary for rows nobody owns — inbound threads, scheduled runs, datasets and
> experiments an erasure de-attributed — asked once per request by the guard, and
> a fork can finally narrow who reads a stranger's inbound messages or a run
> nobody started. `checkOwnerlessReachability()` is the test a fork runs to prove
> its narrowing left someone a key. The default policy reproduces the previous
> role checks with the exceptions listed under Changed — the visible ones on a
> default install are that an admin no longer sees, edits or deletes another
> admin's experiments, and that an admin reaching an experiment that is not
> their own now leaves a trace. The design it implements is
> [`.context/architecture/multi-tenancy-design.md`](./.context/architecture/multi-tenancy-design.md).
>
> **Document Clean Up.** A knowledge document can be cleaned before chunking by
> an agent that can now see the document it edits, with an edit lock, a revision
> history any two points of which can be diffed, and a review card showing what
> actually changed — plus the fixes that made the LLM half work on a default
> install at all.
>
> **Dependencies.** better-auth 1.7.4 with the `issuer` column retired; vitest 5,
> vite 8, plugin-react 6; `zod` declared (it had 145 importers and no
> `package.json` line); 30 minor/patch bumps in one pass. Zero open dependabot
> PRs at the cut.
>
> **Three Dependabot alerts are open at the cut, and your fork will see the same
> three.** `mysql2` (GHSA-3f6p-5ww8-9rcr high, GHSA-rgwj-5xj2-c3m3 moderate) and
> `deepmerge-ts` (GHSA-ggr8-5vv4-36mx high) — both pinned exactly by the Prisma
> 7 CLI (`prisma@7.10.0` → `mysql2@3.15.3`; `@prisma/config@7.10.0` →
> `deepmerge-ts@7.1.5`). Neither is reachable on a Postgres-only install:
> `mysql2` only runs when the CLI connects to a MySQL server, and `deepmerge-ts`
> merges `prisma.config.ts`, which is your own file. 7.10.0 is the newest stable
> Prisma 7; the only upstream fix is Prisma 8, which drops both dependencies and
> is at release-candidate as of this cut. The `dependency-audit` workflow reports
> them as "needing a major bump" and does not fail — that is its documented
> behaviour, not an oversight. The Prisma 8 move is on the Sunrise board.


### Added

- **A test now fails when a source file reads `AiWorkflowExecution`,
  `AiConversation` or `AiMessage` outside the access helpers — and forks
  inherit it.** The always-run test `tests/unit/scripts/ci/ownerless-surfaces.test.ts`
  lists every file under `app/`, `lib/` and `components/` and, through the
  library `scripts/ci/ownerless-surfaces.ts` (a library, not a `check:*` CLI),
  parses each with the TypeScript compiler and finds each
  read of the three models — a property or element access on any receiver, a
  destructured client, a table name in SQL text — and the always-run test names
  any file that neither value-imports the helper for that model nor appears in
  `OWNERLESS_SURFACE_EXCEPTIONS` (`lib/orchestration/access/ownerless-surfaces.ts`,
  beside the helpers) with a reason. Coverage is an import of one of the
  helper's **decisions** — the exported functions that take the
  `AuthenticatedSession`, read off the helper's own source — so an interface
  imported with or without the `type` keyword covers nothing, `isShareActive`
  covers nothing, a namespace reached only for a type covers nothing, and an
  import nothing uses is reported by name. Exceptions are
  `'by-design'` (no caller to scope to) or `'known-gap'` (must name the issue or
  task that closes it, and is reported as stale once the file goes through the
  helper); reasons under 20 characters, duplicate paths and a by-design entry
  claiming to be tracked all fail. The first pass measured 54 files: 23 through
  the helpers, 29 by design, and two known gaps — `approvals/history` (#773) and
  the analytics service, which t-694 closed in this same release (see Changed),
  so the roster ships with **one**. **A fork's own routes and jobs are in the
  roster the moment they exist, so the merge that brings this in goes red on any
  fork file that reads these models directly** — that is the check working.
  Import the helper if it is an admin surface; otherwise declare it in
  **`appOwnerlessSurfaceExceptions`, the third list in `lib/app/ci.ts`**
  (`AppOwnerlessSurfaceException`), which is spread into the core roster and
  validated identically, with no platform file to edit. **It raises the floor;
  it is not a proof** — a file that imports the helper and runs an unscoped
  query beside it passes. Closes #775 as t-692.

- **`checkOwnerlessReachability()` in `lib/auth/orphan-reads.ts` — the test a
  fork runs to prove its authorization policy has not closed a door nobody else
  has a key to.** `canRead`'s `'unattributed'` arm decides the writes over
  ownerless rows as well as the reads, deliberately — there is no `canWrite`
  face (that file says why, and what would change it). So a policy that admits
  _no_ principal to a kind of ownerless row has closed two routes with no other
  door: `DELETE /conversations/:id` on an inbound thread, the only Art. 17 remedy
  a sender with no account has; and the approvals queue for a scheduled run
  paused at a `human_approval` gate, which then waits for the 7-day reap. The
  companion to `checkAuthorizationParity`, run over the same roster of
  principals: pure, no test-framework import, checks the policy it is handed
  rather than the registered one, reports a setup fault (zero principals) as a
  violation, and names each unreachable kind with its consequence. **Name the
  operator principal on the roster, not only the narrowed ones** — the org admin
  your policy is for is _supposed_ to be refused. A default install passes with
  a platform admin named; a `kinds` argument of your own says, at the call site,
  which gaps you have accepted. Settles t-690 and t-691 (the latter moved from
  #776): the seam gains no approver arm on the execution read routes and no
  write face, and the decision with its costs is on the `f-mt-authz` journal.

- **Knowledge documents can be downloaded as text.** New
  `GET /knowledge/documents/:id/download` returns a Markdown attachment, from
  the ⋯ menu on the Manage tab and from the Document Clean Up page header
  (where it follows the visible tab — cleaned or original). `?variant=` picks
  explicitly; omitted takes the best available for the document's state. A
  finished document has had `originalContent` and `processedContent` cleared on
  finalise, so its text is rebuilt from the stored chunks by
  `rebuildTextFromChunks` — ordered by the numeric suffix of `chunkKey`, not the
  lexicographic sort used elsewhere, which puts `-10` before `-2` and sorts by
  section slug first. That rebuild is the ingested text rather than the source
  file, so the menu item says "Download text (from chunks)".

- **The Document Clean Up agent can now see the document it is editing.** Two
  read-only capabilities — `read_document` (a window of numbered lines from the
  working text or the original) and `find_in_document` (line numbers and text
  for a regex) — plus a `knowledge_document` case in `buildContext` that puts
  the document's name, size and a numbered opening excerpt into the system
  prompt each turn. Before this, every cleanup tool reported counts and none
  returned text, and the prompt carried the literal string `No context loader
  for type 'knowledge_document'.`, so the agent chose transforms blind and could
  not tell whether one had done anything. The excerpt is deliberately not cached
  — the document changes almost every turn.

- **`join_wrapped_lines` — the missing tool for PDF text.** Rejoins sentences a
  fixed-width renderer wrapped across lines and words split by a trailing
  hyphen, leaving blank lines, headings, list items and table rows alone.
  Nothing in the toolbox could do this: `collapse_whitespace` works inside a
  line, `strip_lines_matching` tests each line separately (so a `\n` pattern can
  never match), and `strip_matches` can only delete a match, never replace it
  with a space. A mid-word break with no hyphen is not decidable from the text,
  so those line numbers come back in `suspectedSplitWords` rather than being
  guessed at.

- **The Document Clean Up page can now show what actually changed.** The
  document-preview pane gained a **Diff** tab (original vs cleaned) and a
  **History** tab, alongside Cleaned and Original. Both render the rewritten
  `TextDiffViewer`, which reads like a file diff: line numbers down each gutter,
  an added/removed summary, long unchanged runs collapsed behind an expander,
  and a **unified / split** switch. Because split is tight beside the chat, the
  pane header also has an expand control that spans it across the full grid.

- **Any revision can be diffed, not just the newest.** New
  `GET /cleanup/revisions/:version` returns one revision's content plus its
  predecessor's, so the history view answers "what did this step change?" — with
  a selector to compare against the current document instead. The predecessor is
  the highest surviving version below the selected one, not `version - 1`, and
  the response flags `previousPruned` when retention has removed it. The list
  endpoint still sends metadata only; content is fetched one revision at a time.
  The list, diff and restore now live in a shared `<RevisionHistory>` rendered
  by both the History tab and the header's History dialog, replacing the
  drawer's placeholder that could only preview the most recent revision.

- **`lib/app/ci.ts` — a fork declares its own coverage exclusions and always-run
  tests without editing a platform file.** Two lists, both shipped empty:
  `appCoverageExclusions` (`{ pattern, reason }`) is spread into
  `vitest.config.ts`'s `coverage.exclude`, and `appAlwaysRunTests`
  (`{ path, reason }`) onto the end of `ALWAYS_RUN_TESTS` in
  `scripts/ci/scoped-tests.ts`. Adding one `tsx` CLI script and one whole-tree
  test previously cost edits to three Sunrise-owned files — a `tsx` entry point
  is structurally 0% and fails the per-file floor the first time anyone edits it,
  and a test that reads the tree is reachable by no import chain — each a "keep
  mine" conflict on every sync (#759). A fork's entries are guarded, not merely
  typed: a reason under 20 characters and a duplicate
  entry fail either list, and an always-run path additionally has to exist, to be
  something the runner can pass to `vitest` as an argument, and not to sit under
  a directory `vitest.config.ts` excludes from collection — a file that exists
  but is never collected is a declared test that silently never runs. A coverage
  pattern is a glob, so nothing existence-checks it; its required `reason` is
  what a reader has instead. `/pre-pr` step 4f still asks whether an excluded file wants
  a test, and still only reports. Sunrise's own exclusions, including
  `lib/app/eslint.config.mjs`, stay in `vitest.config.ts`, so no fork has to
  re-declare a file upstream ships.

- **The authorization decision is now a seam, not a role check in a guard body.**
  `lib/auth/authorization.ts` ships a policy with three faces —
  `canAdminister(viewer, resource, scope)`, `canRead(viewer, target, scope)` and
  `subjectScope(viewer, scope)`,
  the last returning a Prisma `where` fragment so that a fork's list query and
  its single-row read cannot disagree. No core list endpoint _narrows_ by
  `subjectScope`, since a single-tenant install has one class of admin and
  nothing to narrow to. Both guards call it all the same — to supply
  `session.subjectFilter` and to decide whether a route owed an ownership
  decision (see the `ownership` entry below) — but **not on every request**: only
  where the answer can be used, which is a route that declared no `ownership` or
  one that declared `{ decidedBy: 'policy' }`. All 23 core `withAuth` routes
  declare something else, so they skip it; all but nine of the 263
  `withAdminAuth` routes declare nothing, so they do not. The policy
  is consulted in four places, and which face each asks matters more than the
  count: `withAdminAuth`, `app/admin/layout.tsx` and the maintenance-mode bypass
  in `components/maintenance-wrapper.tsx` ask `canAdminister`, while `withAuth`
  asks `canRead`. Wiring the seam changed none of the then-262 `withAdminAuth`
  handlers — 257 under `/api/v1/admin` — nor the 23 `withAuth` ones, which is the
  point: a fork
  needing a second admin tier (#366) or owner-scoped visibility (#367) had to
  shadow `lib/auth/guards.ts` or edit all of them.

  A fork replaces the policy from the new fork-owned `lib/app/authorization.ts`,
  which is listed among [`VERSIONING.md`](./VERSIONING.md#covered)'s named seams.
  The primitives it calls are `registerAuthorizationPolicy(policy)` and
  `DEFAULT_AUTHORIZATION_POLICY` — spread the latter to replace one face, since a
  policy is registered whole rather than merged, which is what keeps "I overrode
  `canRead` and forgot `subjectScope`" visible in the fork's own diff.
  `SAFE_MODE_POLICY`, `getAuthorizationPolicy()`, `subjectFilterSelects()`,
  `readTargetFor()`, `readSubject()` and the `AuthorizationPolicy` /
  `AuthorizationPrincipal` / `AuthorizationResource` / `AuthorizationScope` /
  `ReadTarget` / `SubjectFilter` / `Ownership` types are exported alongside them.
  Both guards also gain an optional `resource` resolver
  (`withAuth(handler, { resource })`), so a policy can see *which* resource is
  being touched without every handler signature changing downstream; `RouteContext`,
  `WithAdminAuthOptions` and `AuthorizationResourceResolver` are exported from
  `lib/auth/guards.ts` for it. A resolver that throws **or names nothing** denies
  the request — returning `null` is a refusal, not "this route is unscoped" — and
  it runs before the authorization decision, so treat its input as reachable by
  any authenticated caller.

  The read face takes a `ReadTarget` — a three-arm discriminated union
  (`'nothing'` · `'unattributed'` · `'subject'`), built by `readTargetFor()`,
  `readSubject()` or `readUnattributedKind()` — rather than a nullable subject
  id. A policy must answer all
  three arms and **the compiler enforces it**: a `switch` that misses one
  returns `undefined`, which does not satisfy `Promise<boolean>`. That exists
  because a row with no single owner (an org-owned row, or a nullable
  `createdBy` on a `SetNull` model) otherwise arrives indistinguishable from
  "this route named nothing", and the natural line to write against a nullable
  subject — `subject === null || subject === viewer.userId` — permits every
  caller while reading exactly like a check. Sunrise's default narrows
  `'unattributed'` to platform staff, and logs it once per kind **when a
  resolver named the row** — see the ownerless-read entries under **Changed**
  and **Fixed** for the second question that arm answers.

  Every face returns a `Promise` from day one — the org input (§106) needs a
  membership lookup, and a later sync→async conversion would be a sweep of every
  caller — and `scope` is an open struct `{ ownership?, tier?, org? }` so a new
  axis is an added key rather than a changed signature. `checkAuthorizationParity()`
  is exported with no test-framework dependency so a fork can run it over its own
  policy: `canRead` and `subjectScope` diverging is a real defect, caught in review
  of the fork-first version of this contract, and it leaks in one direction and
  hides rows in the other.

  **Behaviour is unchanged with no policy registered**, at all four chokepoints,
  including the arm every core route takes (no resolver ⇒ the policy is asked
  about `{ kind: 'nothing' }` and allows it). Two failure behaviours are worth
  knowing before you fill the seam: a policy method that throws **denies** — and
  so does one that answers with the wrong shape, since `subjectScope` returning a
  `userId` key that is not a usable id would otherwise widen a list to every row —
  and a registration that throws puts the install in a **safe mode** where nobody
  administers anything — Sunrise deliberately does not fall back to its own default
  policy, because a fork's policy usually narrows it and falling back would widen
  access under a log line saying the feature was disabled. The `admin` API-key
  scope stays **platform-only** and is deliberately *not* routed through the seam.

- **`withAuth()` / `withAdminAuth()` now hand the handler the principal they
  decided with.** The second argument is an `AuthenticatedSession` —
  `AuthSession` plus `principal` — so a handler calling `subjectScope()` uses the
  same `AuthorizationPrincipal` the guard asked `canRead` / `canAdminister`
  about. Additive: a handler typed `(request, session: AuthSession)` is
  unchanged and still compiles. It matters because a handler could not previously
  build a correct principal — the credential kind and an API key's scopes are
  known only inside the guard — and the plausible reconstruction
  (`credential: 'session'`) is a **widening** error: `withAuth` accepts a key of
  any scope, so a `chat`-scoped key held by a user whose role is `ADMIN` would be
  judged by the role, and `subjectScope` would answer `{}` (every subject) where
  it should answer `{ userId }`. That divergence sat in the caller, so
  `checkAuthorizationParity` could not see it.

- **`GET /api/v1/users/[id]` now asks the authorization policy instead of the
  platform role.** It is the first core route to declare a `resource` resolver,
  so a fork's narrowing `canRead` narrows it and safe mode refuses it — neither
  of which a decision written inline in the handler could ever do. Three
  behaviour changes:

  - **An API key is judged by its scopes, not its owner's role.** The inline
    check read `session.user.role`, which for a key-authenticated caller is the
    **key owner's** role, and `withAuth` accepts a key of any scope — so a
    `chat`-scoped key belonging to an admin could read every user's profile
    through this route. It now needs the `admin` scope, matching every other
    surface. That cuts both ways and the second direction is **permissive**: the
    inline check re-read the owner's role from the database on every request, so
    demoting them stopped their key immediately, whereas an `admin`-scoped key is
    now sufficient here even after its owner is demoted. That is already true of
    the 257 `/api/v1/admin` routes and of `GET /api/v1/users`, so this route was
    the inconsistent one rather than the safe one — but nothing revokes a key on
    demotion, which is issue #746.
  - The 403's message moves from `Forbidden` to `Access denied`, because the
    refusal comes from the guard. Status `403` and code `FORBIDDEN` are
    unchanged.
  - A malformed id from a non-admin returns `403` rather than `400`: the policy
    decides before the handler validates, so the caller can no longer tell
    "not a valid id" from "not yours".

  Self-read, admin-reads-other and non-admin-reads-other are otherwise
  unchanged. `PATCH` and `DELETE` are untouched — they are `withAdminAuth`, whose
  decision was already behind the seam.

- **`ownership` on `withAuth` / `withAdminAuth` — a route now declares how it
  decides whose rows it may read** (`RouteOwnership` in `lib/auth/guards.ts`).
  This is the declarative owner-scope marker #367 asked for, and the half
  `subjectScope` did not supply: the predicate had one name and one
  implementation, so owner scoping could not be _inconsistent_, but nothing made
  forgetting to call it fail. Four ways to satisfy it — `{ decidedBy: 'policy' }`
  (the handler reads the new `session.subjectFilter`, **and the guard checks that
  it did**), or `{ decidedBy: 'resource' | 'self' | 'nothing', because }` with a
  required sentence. A `resource` resolver does not count on its own: `canRead`
  decided about one row, and says nothing about a list the same handler may also
  run.

  The check is silent on a response that carried no rows, so an early
  `return createRateLimitResponse(...)` — the shape 38 guarded routes here open
  with — is safe. A streamed body is the shape it gets wrong: read the filter
  before handing back the stream.

  **The obligation only exists when the caller is actually narrowed.** Each guard
  asks `subjectScope(principal)` when the answer can be used; `{}` means this caller may see
  every subject, so there is nothing to forget. That runtime fact is the only
  thing separating a leak from correct behaviour on this axis — in a
  single-tenant install a route reading every row is right — which is why this is
  a guard check and not a lint rule or a build-time scan.

  `AuthenticatedSession` gains `subjectFilter`, so a handler never rebuilds a
  principal to ask for it. On a route that declared `'policy'` it is the policy's
  answer for this caller; on one that did not, reading it logs and yields
  `{ userId }` — the narrowest value, never `{}`.

  **Breaking for forks, in their test suite.** All 23 of Sunrise's own `withAuth`
  handlers now declare one — 22 `'self'` or `'nothing'` with a reason, and
  `GET /api/v1/users/[id]` `'resource'` — because a member is narrowed to their
  own rows under the default policy. The `withAdminAuth` handlers declare
  nothing, because a platform admin is unrestricted — except the nine
  experiments handlers, which declare `'self'` because they scope themselves by
  hand rather than by policy (see the experiments entry under **Changed**). A fork's route tests will fail until they declare one — that is
  the signal, and the error message names the fix. Only the test environment
  refuses; development and production log once per route. That reversal is
  deliberate: the documented one-line `canAdminister` override leaves the default
  `subjectScope`, so an org admin is narrowed and all 262 admin routes owe a
  declaration at the same moment — a refusing dev server would mean an admin
  console that does not start, for following the recipe. `OWNERSHIP_GAP_ACTION`
  is a constant a fork can harden to refuse everywhere.

  It cannot see past the route: a handler declaring `'nothing'` that calls a
  library function reading the whole table is honest and still leaky. Closing
  that needs a control at the query, which is the tenancy chokepoint in
  `lib/db/client.ts`.

- `registerProviderEligibility(resolver)` in
  `lib/orchestration/llm/provider-eligibility.ts`, registered from the new
  fork-owned `lib/app/llm-providers.ts` — constrains which providers Sunrise may
  choose on a caller's behalf. Today it silently attaches up to three other
  configured providers as automatic fallbacks whenever an agent has no explicit
  list, and picks the primary itself whenever an agent leaves that field blank;
  on a shared install either can send an org's prompts to a provider it never
  approved. It is listed among
  [`VERSIONING.md`](./VERSIONING.md#covered)'s named seams, so it sits inside the
  version contract: that file states the list *is* the public surface, and a seam
  absent from it is owed no breaking-change announcement.

  The rule is consulted at two chokepoints: `resolveEligibleProviders` — the
  agent-binding resolver AND the agent form's own preview, so the form cannot
  show an operator a provider the rule forbids while the runtime uses a
  different one — and `isProviderEligible`, its single-candidate form, at the
  five paths that resolve a provider without ever reaching the resolver. It
  wires itself lazily on first use rather than as a consumer's import side
  effect, so which module reached it first cannot change whether the rule
  applies. `.context/orchestration/llm-providers.md` carries the per-path
  coverage table, which names the covered paths and the deliberately-uncovered
  ones. The table is hand-derived and was short on all three occasions it was
  checked, so **do not read the seam, or that table, as a process-wide
  boundary.** The same file documents the Proxy every manager-built provider
  passes through, the two routes that bypass the provider manager entirely,
  and the limit on the whole guarantee — it binds Sunrise core, not fork code.
  - **Covers** the auto-picked primary and both fallback lists (the agent's own
    and the automatic fill), at **both** of the resolver's return paths — a
    fully-configured agent exits early and never reaches the candidates block,
    so filtering only the latter would leave the majority of agents
    unconstrained — plus the five paths that never reach the resolver: a
    workflow step with no `modelOverride`, knowledge keyword enrichment, a
    retroactive review whose model came from neither a request override nor
    `EVALUATION_JUDGE_MODEL`, audio transcription's matrix fallback, and the
    knowledge embedder's fallback chain. The first three resolve the `chat`
    task default and inherit whatever provider that model names; the fourth
    walks the audio matrix in order and would otherwise send a caller's voice
    recording to whichever row sorts first; the fifth walks a preference chain
    and would otherwise send an org's document text and every search query to
    whichever arm answered first.
  - **Does not cover, by design**, an explicit `agent.provider`, an explicit
    step or review `modelOverride`, an operator's pinned audio default, or the
    `EVALUATION_DEFAULT_*` / `EVALUATION_JUDGE_MODEL` environment variables.
    Each is an operator's recorded decision, and rerouting one would make a
    request answer from a provider its own configuration does not name. Enforce
    those at write time — do not offer a provider the org has not approved.
  - `ctx.source` is `'primary' | 'system' | 'explicit'`, so a rule can be
    stricter about what nobody asked for than about what an operator wrote down.
    The four non-resolver paths reuse `'primary'` rather than adding a fourth
    value: an unanswered source fails open, so a new one would mean every rule
    already written silently did not cover the paths it was added for.
    `ctx.task` separates them — audio arrives as `'audio'`, the rest as
    `'chat'`. A rule cannot widen or reorder the candidate set.
  - **Fail-closed, in each path's own vocabulary.** A rule that throws, or
    permits nothing, denies every candidate — a restriction that cannot be
    evaluated must not be read as permission. The resolver raises the new
    `NoEligibleProviderError` (`code: no_eligible_provider`), deliberately
    distinct from `NoProviderConfiguredError`: "configured but not permitted"
    and "nothing is set up" are different fixes in different places. A workflow
    step raises a **non-retriable** `ExecutorError` with code
    `provider_not_permitted`, so its `errorStrategy` decides routing and a
    `retry` does not spend its budget re-asking a deterministic question.
    Keyword enrichment raises the new `ProviderNotPermittedError` before a
    single chunk is read, and `POST …/enrich-keywords` answers **403** with code
    `provider_not_permitted`; `POST …/executions/:id/review` answers the same
    403 before the judge runs. Audio is the exception, deliberately:
    `tryAudioRow` returns `null` for a barred row exactly as it already does for
    an open breaker or a missing `transcribe()`, so the loop tries the next
    matrix row, and only an entirely unpermitted matrix leaves
    `getAudioProvider()` null — which every caller already reports as
    speech-to-text unavailable. In every case the refusal happens before the
    provider is constructed, so nothing left the deployment. An agent that names
    its provider keeps working and loses only its fallbacks.
  - **With nothing registered it returns its input unchanged**, so single-tenant
    behaviour is byte-identical and there is no dormant second code path.

- `AiCostLog.userId` — a nullable `User` foreign key (`onDelete: SetNull`,
  indexed) so cost attribution survives the agent, the conversation and the user
  it was recorded against. Threaded from every `logCost` call site that has a
  session user **on the request paths**: chat turns and their rolling
  summaries, per-message and knowledge-search embeddings (including the MCP
  knowledge resource, which attributes to the API key's owner as its tool calls
  already did), capability dispatches, workflow steps, evaluation runs and the
  admin routes. **Document ingestion is a deliberate exception**, on the
  same line the export manifest draws between a subject's own data and org
  config they authored: a knowledge document is org config, so an admin
  uploading a corpus is doing the organisation's work rather than incurring
  personal usage. Attributing it would put org-wide corpus spend inside one
  person's subject export. The rule is *attribute to whoever asked for the
  work*, not *whenever a `User` id is in scope*. `EmbeddingAttribution`
  (`lib/orchestration/knowledge/embedder.ts`) gains `userId` for the same
  reason its other three keys exist — the embedding a chat turn causes is that
  turn's spend, and attributing the chat row while leaving the embedding row
  unattributed would split one turn's cost across two owners. **NULL is a correct
  value**, not a backfill gap — knowledge ingestion, keyword enrichment,
  scheduled and trigger-driven runs, and embed-widget traffic have no `User`
  behind them, as do all rows written before this column. A data subject's
  export now includes their own usage rows: `AiCostLog` moves out of
  `EXCLUDED_SOURCES` (whose stated reason, "it carries no user link", this
  change falsified) into `SUBJECT_DATA_SOURCES` with disposition `export`.
- `isEmbedUserId()` and `EMBED_USER_ID_PREFIX` in `lib/embed/auth.ts` — the
  predicate for "this id is a synthetic embed visitor, not a `User` row".
  Applied to the cost-attribution paths, where an embed visitor id would raise
  P2003 and — because `logCost` swallows write failures — silently discard the
  cost row. Mirrors `isWorkflowAgentId`, which exists for the identical reason
  on `agentId`. Two caveats worth stating plainly: the failure is not currently
  reachable (an embed turn already fails earlier, at conversation-create, for
  the same reason — #705), so the guard's value is that the loss cannot appear
  unnoticed when #705 is fixed; and other `user`-FK writers reached from a
  caller id (`AiUserMemory`, `AiWorkflowExecution` via `run-workflow`) are
  deliberately not guarded — they fail loudly, and how a visitor should behave
  there belongs to #705.

- `registerRateLimitKeyResolver(key, resolver)` in `lib/security/rate-limit-policy.ts`
  opens the rate-limit **key** space to forks the way `registerRateLimitTier` opens
  the tier space: a fork can bucket requests by anything it can derive from the
  request (an org, a workspace, a device id) instead of only the four built-in
  strategies. `RateLimitRule.key` widens to `RateLimitKey | (string & {})` to
  match; a rule naming a custom key with no registered resolver throws at
  registration, and built-in strategies cannot be overridden. This closes the
  "a registry seam is only as open as its narrowest type" gap the multi-tenancy
  research called out — per-org quotas become expressible without editing
  `lib/security/`. `getClientIP()` now accepts anything headers-bearing
  (`{ headers: Headers }`, so plain `Request` too), so a resolver can reach the
  **validated** client IP rather than parsing `x-forwarded-for` itself. Note
  this is not a licence to bucket on unverified input: a resolver's identifier
  must derive from something the caller cannot freely choose, because
  compositing with the IP bounds who *shares* a bucket, not how many buckets one
  caller can *mint*.
- `rlsEnabled(table, { requireForced? })` and `policyExists(table, policy)` probe
  factories in `lib/db/drift-probes.ts` (the drift-probe registry's primitives).
  A fork running the multi-tenancy retrofit can now assert its Row-Level-Security
  posture per table as registry one-liners instead of hand-rolled `pg_policies`
  catalog SQL. `rlsEnabled` requires `FORCE ROW LEVEL SECURITY` by default,
  because an unforced table fails open for its owner — waive it per table with
  `{ requireForced: false }`.

- `resolveEmbeddingAvailability()` and the `EmbeddingAvailability` type exported
  from `lib/orchestration/knowledge/embedder.ts` — answers "can this install
  embed right now, and if not why?" by running the resolver rather than by
  counting provider rows. Those were the same question until the embedding chain
  started consulting the eligibility rule (below).

  `GET /api/v1/admin/orchestration/knowledge/embedding-status` gains a
  **`providerState`** field carrying one of `'ok'`, `'none_configured'`,
  `'none_permitted'` or `'unknown'`. `hasActiveProvider` keeps its name and
  still gates the "Generate Embeddings" affordance, so existing consumers keep
  working — but its **meaning has changed**: it previously meant "an active
  provider row exists, or `OPENAI_API_KEY` is set", which on a fork whose rule
  refuses every arm reported `true` while embedding could not run.

  A boolean alone is not enough, which is why `providerState` exists. The admin
  banner picks its remedy from it, and "nothing is set up" and "your policy
  refuses the providers you have" need opposite remedies — telling the second
  operator to "add an embedding provider" sends them to add rows that are
  already there, the precise mistake `NoEligibleProviderError`'s docstring
  exists to prevent. `'unknown'` covers a lookup that failed rather than a
  verdict; the endpoint still returns the chunk counts in that case, because
  500ing loses them and the client renders the same misleading banner anyway.


- `UNCONFIGURED_OPENAI_SLUG` (`'env:openai'`) exported from
  `lib/orchestration/knowledge/embedder.ts`. The embedder's last fallback arm
  reaches `api.openai.com` off a bare `OPENAI_API_KEY` with no
  `AiProviderConfig` row behind it — so until now it had no name, and a
  provider with no name cannot be permitted or denied by a rule that works on
  names. The escape hatch stays (it is what makes knowledge ingestion work on a
  fresh install); it is no longer anonymous. The colon guarantees no collision
  with a real slug, which `slugSchema` restricts to
  `^[a-z0-9]+(?:-[a-z0-9]+)*$`.

### Changed

- **The five analytics query functions take the guard's session, and the
  analytics routes now follow the authorization policy on threads nobody
  owns.** `getPopularTopics`, `getUnansweredQuestions`, `getEngagementMetrics`,
  `getContentGaps` and `getFeedbackSummary` (`@/lib/orchestration/analytics`)
  each take `(query, session)`; a fork calling them directly adds the argument.
  Every read they make now carries `deploymentWideConversationWhere(session)`,
  a new export of `@/lib/orchestration/access/conversation-access` for a
  reader that aggregates every user's conversations by design and asks the
  policy only about the ownerless ones: `{}` when `canRead` admits the caller
  an unattributed conversation read, `{ userId: { not: null } }` when it
  refuses. On a default install nothing changes — the clause is empty and every
  `where` is what it was. On a fork whose policy refuses an admin threads nobody
  owns, inbound threads drop out of every analytics section, and
  `/analytics/unanswered` stops returning the sender's question verbatim to a
  caller the conversation routes already 404. The service leaves the
  ownerless-surface roster (t-694). It does **not** take the per-caller
  `conversationVisibilityWhere`: a member's chat with a public agent is outside
  that set and inside the aggregate, and narrowing to it would have emptied the
  dashboard on every install.
- **`adminCanViewConversation()` returns a discriminated union on `ok`, so a
  permitted result's `basis` is never `null`.** `AdminCanViewResult` used to be
  one shape with `basis: AccessBasis | null` for both outcomes; a caller that
  had already thrown on `!ok` still held a nullable basis, and four routes
  answered that with `access.basis ?? 'owner'` — which `logConversationAccess`
  skips, so an unclassifiable read of a stranger's inbound thread would have
  written **no audit row at all**. The state is unrepresentable in behaviour
  (the helper classifies the row itself and every permitted branch names its
  basis), so the two-state type was the defect. Narrowing on `ok` now gives
  `basis: AccessBasis`; the six evaluation-dataset handlers that wrote
  `datasetAccessBasis(...) ?? 'orphan'` narrow a null to a 404 instead, as the
  detail route's `loadDataset` always has — and so does `POST
  /evaluations/datasets/:id/claim`, which answered a null with `409 Dataset
  already has an owner`, confirming to the caller that a row they should never
  have reached exists. **No behaviour moves on a default
  install** — the null arm is unreachable through today's routes — so this
  changes what _would_ be recorded once the ownership axis widens, not what is
  recorded now. A fork reading the result: property access is unchanged and a
  `?? 'owner'` after an `ok` check is now merely redundant; a fork
  _constructing_ one as `{ ok: true, basis: null }` no longer compiles, which
  is the point. The coupling — widen a visibility clause, widen its basis type
  in the same change — is written on `DatasetAccessBasis` and
  `ExperimentAccessBasis` (t-693).

- **`POST /api/v1/admin/orchestration/conversations/clear` with `allUsers` now
  asks the authorization policy about the threads nobody owns, as the targeted
  `DELETE /conversations/:id` always has.** Inbound SMS / email / Slack threads
  carry `userId = null` (#502). The targeted delete gated one of them on
  `adminCanViewConversation`, which reads the policy's `'unattributed'` answer;
  the bulk route consulted nothing — so a fork narrowing `canRead` refused an
  admin a single inbound thread and let them destroy every inbound thread in the
  deployment through the blunt instrument. The bulk route now reads the same
  answer (`session.unattributedReads.conversation`) and, for a caller the policy
  refuses, adds `userId: { not: null }` — ownerless rows are in their set
  exactly when they are in their list. **Only that arm is policy-gated**: other
  users' owned rows stay in `allUsers` whatever the policy says, as they always
  have, because the bulk route is wider than the per-id rule by design and
  `subjectScope` — not this seam — is what would narrow it. The route log and the
  `conversation.bulk_clear` audit row both carry `ownerlessExcluded: true`, and
  the response shape is unchanged. **A default
  install is unchanged**: the built-in policy admits a platform admin, so
  `allUsers` still clears inbound threads, and the route's existing tests prove
  it by still passing. Pinned against both routes, in both directions, in
  `tests/unit/app/api/v1/admin/orchestration/conversations/policy-narrowing.test.ts`
  (t-691).

- **One mechanism for "nobody owns this", and an admin reaching an experiment
  that is not their own now leaves a trace.** Four models can hold a row nobody
  owns, and until now they answered the question through two mechanisms: the
  `lib/orchestration/access/` family returned a named **basis**, while
  `lib/orchestration/experiments/visible-scope.ts` returned a **boolean**. That
  difference was not cosmetic — a handler holding only a boolean cannot say
  whether the row it just touched was its own, which is why experiments logged
  nothing when an admin reached a de-attributed one while datasets and
  conversations did.

  `visible-scope.ts` is gone. `lib/orchestration/access/experiment-access.ts`
  takes its place, and the directory is now the roster: one module per model, all
  four returning a basis and a `where` fragment, all four reading
  `session.unattributedReads`. `.context/auth/authorization.md` carries the table
  — model, owner column, helper, bases — because the absence of it is how the
  second mechanism came to be built without anyone noticing the first.

  **All four readers are synchronous.** `datasetVisibilityWhere(session)` and the
  experiments helper used to `await mayReadUnattributed`, asking the policy a
  second time for an answer the guard had already resolved; 20 `await`s at call
  sites across 16 route files go with them. Neither module declares a
  `*_RESOURCE_KIND` constant any more, and that is a fix rather than a
  deduplication: the record's keys *are* `UNATTRIBUTED_READ_KINDS`, so
  `session.unattributedReads.dataset` cannot drift out of the list without
  failing to compile, where an annotated constant could drift to a **sibling's**
  value and still build — `'dataset'` and `'experiment'` are both members of the
  union. `mayReadUnattributed` stays for a fork with an ownerless model of its
  own.

  **`'system'` and `'orphan'` stay distinct, and the schema is why.**
  `AiConversation.userId` and `AiWorkflowExecution.userId` are
  `onDelete: Cascade`, so a null there can only mean the row was *born*
  ownerless; `AiDataset.userId` and `AiExperiment.createdBy` are `SetNull`, so a
  null there can only mean an erasure *detached* it. One name for both would
  assert something the database forbids, and would put a stranger's live
  correspondence and a de-attributed test fixture under the same audit weight.
  This converged the mechanism, deliberately not the vocabulary.

  **Operators will see audit rows that were not there before.** Seven of the
  eight `experiment.*` actions now carry `metadata.accessBasis`, and three are
  new: `experiment.view` and `experiment.compare_view` (written only when the row
  is an orphan) and `experiment.verdict_compute` (the one mutation in the family
  that recorded nothing at all). The experiment list writes no row, as the
  dataset list does not.

  **The two `SetNull` models differ on writes, deliberately.** Datasets skip
  `'owner'` everywhere, so an admin renaming their own dataset leaves no record.
  Experiments skip it on **reads only**: every experiment mutation already wrote
  a config-change row for every caller before the basis existed, and narrowing
  that to match datasets would have deleted rows an operator can read today.
  Which rule applies is a **required field at each call site**
  (`ExperimentAuditRule`), with no default, so a new experiment route cannot
  inherit the decision by accident.

  **Breaking for a fork** in three ways — two that fail the build, one that only
  lint catches.
  `datasetVisibilityWhere(session)` returns a `where` fragment rather than a
  promise — drop the `await`; a fork that keeps it gets a passing type-check and
  a working query, because `await` on a non-promise is legal, so lint
  (`@typescript-eslint/await-thenable`) rather than `tsc` is what flags the
  leftovers. `DATASET_RESOURCE_KIND` and `EXPERIMENT_RESOURCE_KIND` are removed —
  read `session.unattributedReads.<kind>` instead of passing a string. And
  `@/lib/orchestration/experiments/visible-scope` no longer resolves:
  `visibleExperimentClause` is `experimentVisibilityWhere` and `isUnowned(row)`
  is `experimentAccessBasis(row, session.user.id) === 'orphan'`, both from
  `@/lib/orchestration/access/experiment-access`.

  **Four refusals were tightened along the way, none of them reachable through
  today's routes.** `POST /experiments/:id/verdicts` and `GET
  /experiments/:id/compare` gained the defence-in-depth check on their bound
  dataset that `POST /experiments/:id/run` has carried since t-678 — the dataset
  must be one the caller may read, and all three now answer a 404 naming the
  **dataset** rather than claiming the experiment does not exist. `run`'s status
  write is pinned to the ownership its read saw, matching PATCH, DELETE and
  verdicts, so an orphan claimed mid-run can no longer be flipped to `running` by
  the admin who no longer holds it. And `POST /experiments/:id/claim` answers a
  row it cannot see with 404 rather than a 409 that would confirm the row exists.

  Reachability is the same for all four: `POST /experiments` is the only path
  that binds a dataset and it enforces `datasetVisibilityWhere`, and the update
  schema refuses `datasetId`, so a fork that has **added a second
  experiment-create path** is the one that will notice these.

  A default install is unchanged across all four models. This moved no
  visibility, only the machinery under it — plus the audit rows above, which are
  additive, and the four refusals above, which are unreachable without a fork's
  own second create path.

- **A fork can finally narrow who reads a stranger's inbound messages.** When a
  member of the public texts, emails or Slacks an agent, the thread is stored
  owned by nobody (`AiConversation.userId = null`, #502) — the correspondence is
  theirs, not the operator's who configured the channel. To keep those threads
  reachable, `lib/orchestration/access/conversation-access.ts` hard-coded the
  answer: every admin read every inbound thread. Correct for one company running
  its own install; indefensible under a customer tier, where one tenant's staff
  would read another tenant's customers' messages. It now reads
  `session.unattributedReads.conversation`, so a policy refusing `'unattributed'`
  reads closes the conversations list, semantic search, the detail / messages /
  provenance routes, the observability dashboard's conversation counts, and the
  `conversation_turn` arm of the evaluation-dataset capture route.

  Of the four ownerless-capable models, this is the one holding a living third
  party's data — someone with no account here and no way to see who read it —
  which is why it was worth doing even though the seam it plugs into is younger
  than the problem.

  **`conversationVisibilityWhere(session)` is new**, and is the reason this was
  more than a signature change: the module had a yes/no face and no set face, so
  `conversations/route.ts` spelled the three arms out again and the observability
  dashboard spelled two of them out a third time. Both now call the fragment.
  It takes `{ excludeShared }` for a caller counting its *own* conversations,
  where a thread merely shared with the admin would overstate the total; that
  only ever narrows.

  **Only the ownerless arm asks the policy, and a fork should know it.** Owning a
  conversation and holding an active share are facts about one caller and one
  row, not questions about a class of rows — so an admin handed an active share
  still reads that thread whatever `canRead` says. Widening *that* belongs to the
  identity work, not here. No policy value can widen the owner or share arms,
  which is what stops "nobody owns this" being rewritten into "somebody else owns
  this".

  **Read the next paragraph before you register a narrowing policy.** `canRead`
  is a read predicate, and `PATCH` / `DELETE /conversations/:id` gate on it —
  so refusing a caller unattributed reads also refuses them the per-thread
  **erasure** route for inbound threads. That route matters more than it sounds:
  the person who sent those messages has no account, so `eraseUser()` cannot
  reach them and deleting the thread is the only Art. 17 remedy they have. This
  is settled, not pending: there is deliberately no separate write question for
  ownerless rows, `POST /conversations/clear` with `allUsers` now reads the same
  policy answer (see the entry under **Changed**), and **a fork narrowing this arm
  must keep some principal its own policy admits for ownerless threads** —
  `checkOwnerlessReachability` (under **Added**) is the test that fails, naming
  this consequence, when it has not. `lib/auth/orphan-reads.ts` already warned
  that widening this arm grants more than reading; this is the same coupling
  seen from the other side, and that file now carries the reasoning for both.

  **Breaking for a fork that calls the helper**, which
  [`.context/privacy/data-erasure.md`](./.context/privacy/data-erasure.md) tells
  you to rather than hand-rolling a `userId` comparison:
  `adminCanViewConversation(id, session)` takes the `AuthenticatedSession` where
  it took an admin user id. Pass `session`, not `session.user.id`.

  Two things worth knowing about the shape. Semantic search keeps a hand-written
  SQL predicate — a pgvector distance query is not expressible through Prisma's
  query builder — so the rule genuinely exists twice; the copies are pinned
  against each other in `policy-narrowing.test.ts`, including the expiry
  boundary, where `gt` versus `gte` decides whether a share expiring exactly now
  appears in a list that its detail route would refuse. The share arm also
  excludes ownerless rows in both spellings, which is what keeps the set form in
  step with the yes/no one: that decides an ownerless row on the policy alone and
  never reaches its share check. And narrowing visibility
  narrows the audit trail with it, in the safe direction: a thread that is no
  longer returned is not read, so there is nothing to record. A row returned
  *without* a log would be the defect, which is why the basis is still derived
  from the row rather than assumed from the query.

- **A fork can finally narrow who sees workflow runs nobody started.**
  `lib/orchestration/access/execution-access.ts` decided that question itself:
  every admin saw every schedule- and inbound-triggered run (`userId = null`,
  #502). Correct on a single-tenant install and wrong under a customer tier,
  where one tenant's admin would see another tenant's scheduled runs — and a
  fork registering a narrowing `canRead` changed nothing, because the helper
  never asked. It now reads `session.unattributedReads.execution`, so a policy
  that refuses `'unattributed'` reads closes the executions list, the sidebar
  status counts, the live-engine dashboard, **the execution counts on** the
  observability dashboard (its conversation counts are not behind the policy
  yet), the workflow-execute resume path and the `workflow_execution` arm of the
  evaluation-dataset capture route, and turns nine of the twelve
  `/executions/:id` routes into 404s — `rerun` among them, which is narrowed by
  the `where` fragment rather than by the yes/no helper. Another admin's *own* run stays invisible
  whatever the policy says: "nobody owns this" is a third case, not a softer
  spelling of "someone else's".

  **The other three are `approve`, `reject` and `cancel`, and they are
  deliberately not fully behind the seam.** Each carries a second, independent
  grant: an admin named as an approver in that run's own trace may act on it even
  when they cannot otherwise see it (`cancel` only while the run is
  `paused_for_approval`). That is a per-run nomination the workflow made rather
  than an answer to the ownerless question, so it is left exactly as it was — the
  same line `conversation-access.ts` draws around its `'shared'` basis.

  **Know what a narrowing policy costs you before you register one — two
  operator paths lose their manual controls.** A wedged scheduled run counts as
  zero on the live-engine Running / Queued / Orphaned cards (the Provider
  in-flight card is process-wide and unaffected), and `force-fail`, the escape
  hatch for exactly that situation, is gated solely on `adminCanViewExecution`
  with no second grant of any kind — so the run cannot be seen, drilled into, or
  killed **by hand**. And a run paused at an approval gate is absent from the
  approvals queue, zero in the badge, and 404 on its detail route, though a named
  approver could still clear it if they learned the id from somewhere. Neither is
  reachable on a default install.

  **Automatic recovery is unaffected**, which is the difference between an
  annoyance and an outage: `reapZombieExecutions` (the `zombieReaper` platform
  job) filters on status and a time cutoff with no `userId` and no policy, so it
  still force-fails a stuck `running` row after 30 minutes, a `pending` one after
  an hour, and an abandoned approval after 7 days. What a narrowing fork loses is
  **operator-initiated** recovery inside those windows, for the callers its
  policy refuses. Keep a vendor-level operator role your own policy admits so an
  engineer can act sooner — that is the settled answer for both halves, below.

  **The approver carve-out covers the act and not the discovery, so do not read
  it as "approvals keep working" for a caller the policy refuses.** The list,
  detail and live routes have no approver arm — on any install: a delegated
  approver who is neither the run's owner nor admitted to it has always reached
  their gate by notification link, as `orchestration-approvals.md` documents.
  Under a narrowing policy that extends to scheduled runs: absent from the
  approvals queue, zero in the badge, 404 on the detail route, while the
  `approve` POST would still succeed for the named approver if they learned the
  id. **Settled with t-690 rather than fixed: the read routes keep no approver
  arm, and a fork that narrows `canRead` must admit some principal to ownerless
  `execution` rows** or its scheduled workflows' gates wait for the 7-day reap.
  An approver arm on the read side would be a product change for every install
  (a named approver would see another admin's owned paused run, which they
  cannot today) and needs the approver set denormalised off the trace JSON; it
  is captured separately. `checkOwnerlessReachability` (under **Added**) is the
  test that fails, naming this consequence, when a policy admits nobody.

  **A default install is unchanged** — every system-owned run stays visible to a
  platform admin, and the helper's existing tests prove it by still passing.

  **Breaking for a fork that calls these helpers**, which
  [`.context/privacy/data-erasure.md`](./.context/privacy/data-erasure.md) tells
  you to rather than hand-rolling a `userId` comparison.
  `executionAccessBasis(row, session)`, `adminCanViewExecution(row, session)` and
  `executionVisibilityWhere(session)` take the `AuthenticatedSession` where they
  took an admin user id; pass `session`, not `session.user.id`. They stay
  **synchronous** — that is what t-684's eager resolution bought, and why this
  was a signature change rather than a restructuring of every call site that
  builds a `where` fragment inline. `getLiveEngineSnapshot()`'s option moves the
  same way: `{ session }`, not `{ userId }`.

  Two smaller things ride along. `executionAccessBasis` re-asks the ownerless
  question rather than classifying an already-admitted row, unlike its dataset
  sibling — the detail routes fetch by id and then ask, so without that a
  narrowing fork would get a filtered list whose rows still opened. And the
  visibility fragment is now `AND`-composed at every call site, including the
  rerun route and the live-engine queries that spread it: the widened fragment's
  key is `OR`, and a boundary sitting at the same level as the next filter
  someone adds is one edit from being flattened.

- **The coverage-exclusion drift guard resolves `vitest.config.ts` instead of
  parsing it.** `tests/unit/scripts/ci/missing-tests.test.ts` used to extract
  single-quoted literals from the config's text, which cannot see a spread — the
  fork tail above would have been invisible to it, leaving the guard green while
  it silently stopped covering half the list, the same shape as #687. It imports
  the config and reads the evaluated array now, and throws rather than reporting
  an empty list if that read ever returns a non-array. Forks that copied the
  parse into a check of their own should do the same.
- **`validateAlwaysRun` accepts every test suffix `vitest.config.ts` collects**,
  not `.test.ts` alone. It runs inside the runner's self-test, so a rejected
  entry stopped the whole scoped gate rather than skipping one test — a fork
  declaring a `.spec.ts` whole-tree test would have met that. `tests/a.ts` is
  still rejected.

- **"May this admin see rows nobody owns?" is now asked once per request, by the
  guard, and the answer rides on the session.** Four core models can hold a row
  with a null owner — `AiConversation` and `AiWorkflowExecution` born that way
  (inbound threads, scheduled runs), `AiDataset` and `AiExperiment` left that way
  by an Art. 17 erasure — and an owner clause keyed on the caller answers "not
  yours" for all of them. `AuthenticatedSession` gains `unattributedReads`, a
  total record `{ conversation, dataset, execution, experiment }` of booleans,
  each one `canRead`'s `'unattributed'` arm answered for that kind before the
  handler ran. Read it, do not call for it:

  ```ts
  const where = session.unattributedReads.experiment
    ? { OR: [{ createdBy: session.user.id }, { createdBy: null }] }
    : { createdBy: session.user.id };
  ```

  **No behaviour moved when this landed**, and a default install served exactly
  what it served before at every stage. All four readers were converged onto the
  record later in this same release — executions, then conversations, then
  datasets and experiments together (the three entries at the top of
  **Changed**, above). This paragraph used to say the other three still asked on
  demand; they do not, and `experiments/visible-scope.ts` no longer exists.

  **The cost is eager and a fork inherits it.** The policy is asked once per kind
  on **every** guarded request, `withAuth` included, and on requests touching
  none of these models. On a default install that is free — the built-in rule
  does no I/O. **A fork whose `canRead` hits a database will want to cache — per
  request, not per process.** The policy object lives for the life of the
  process, so a `Map` keyed on `userId` hung off it serves a demoted admin their
  old answer until the next deploy. Eager was chosen over asking on demand so the readers stay
  synchronous: they compose `where` fragments inline inside larger objects, where
  an `await` has nowhere clean to go, and making them async would put one at
  every call site for a question most requests never ask.

  New in `lib/auth/orphan-reads.ts`: `UNATTRIBUTED_READ_KINDS` (the canonical
  spelling of each kind — a second spelling elsewhere splits the policy's answer
  in two silently), `resolveUnattributedReads()`, and the `UnattributedReads` /
  `UnattributedReadKind` types. `mayReadUnattributed(principal, kind)` stays, and
  is what a fork with an ownerless model of its own calls: its `kind` is open,
  while the precomputed record is closed over the core kinds the guards can
  enumerate.

  **Breaking for a fork that builds a `ReadTarget` by hand.** The
  `'unattributed'` arm gains a required
  `asking: 'this-row' | 'any-row-of-this-kind'` (`UnattributedQuestion`), so
  `{ kind: 'unattributed', resource }` no longer type-checks — use
  `readTargetFor(resource)` or the new `readUnattributedKind(kind)`, which is
  what the docblock has always said. A fork's `canRead` still **compiles**
  unchanged: it switches on `kind`, the arm is still called `'unattributed'`, and
  a policy answering both questions alike can ignore the new field. **What it
  receives did change**, so read this before assuming the upgrade is free: that
  arm now arrives on *every* guarded request, four times, carrying a resource
  with only a `kind` — no `id`, no `orgId`. A policy that reaches into the
  resource was written when the arm only ever came from a resolver, and now sees
  those fields absent. **Two outcomes, and only one of them is safe.** A policy
  that *dereferences* — `findUnique({ where: { id: target.resource.id } })` —
  throws, and a throwing policy is answered by safe mode, which denies. A policy
  that *compares* — `target.resource.orgId === scope.org` — evaluates
  `undefined === undefined` to **`true`** and grants ownerless reads it was
  written to refuse. That is a widening, on every guarded request, from an
  upgrade that compiles clean.

  **So branch on `asking`**: answer `'any-row-of-this-kind'` from the principal
  alone, and keep the resource-reading logic on the `'this-row'` path where a
  resolver actually populated it. That is what the field is for. That is why this extends
  the existing arm rather than adding a fourth `ReadTarget` shape, which would
  have broken every exhaustive `switch` including the one
  `lib/app/authorization.ts` ships as its worked example.

- **Evaluation datasets orphaned by an erasure are reachable again, and every
  dataset read now goes through one definition.** `AiDataset.userId` is
  `SetNull`, so erasing an admin under Art. 17 keeps their datasets and drops
  the link — and because every dataset route scoped to the caller, those rows
  were invisible to everyone, deletable by nobody and pruned by nothing. The
  visible set is now "mine, plus nobody's", with the second half gated on
  `canRead`'s `'unattributed'` arm so a fork narrows it by registering a policy
  rather than by editing a route. Another admin's *owned* dataset is still a
  404, unchanged.

  New: `lib/orchestration/access/dataset-access.ts` — `datasetVisibilityWhere()`,
  `datasetAccessBasis()`, `adminCanViewDataset()` and `logDatasetAccess()`,
  filed beside the `conversation-access` and `execution-access` helpers it
  mirrors. Every `AiDataset` read behind an admin **route** now composes that
  fragment, including the three outside the datasets directory — run create, run
  estimate and experiment create — because a dataset you can see but cannot run
  against is the incoherence this family already had once. Two library readers
  stay unscoped by design and say so at the query
  (`evaluations/datasets/append-cases.ts`, `cost-estimation/evaluation-cost.ts`);
  both are reachable only through routes that resolve the dataset first, and the
  write in the former is pinned to the owner its caller observed. The subject
  export (`lib/privacy/export-sources.ts`) reads by subject and is unrelated.

  New route `POST /api/v1/admin/orchestration/evaluations/datasets/:id/claim`
  lets an admin adopt an ownerless dataset. Only an unowned row can be taken:
  another admin's is a 404 indistinguishable from a missing one, and one you
  already own is a 409.

  **Non-owner access is audited.** Reading, updating, deleting or claiming an
  ownerless dataset writes an admin-audit row carrying `accessBasis: 'orphan'`,
  following the rule `conversation-access.ts` set for `'system'` rows. List
  pages are deliberately not logged — burying the rows that matter under one
  entry per page view helps nobody. The basis is `'orphan'` rather than the
  conversations' `'system'` on purpose: same column state, different story — a
  `'system'` row was never personal, an `'orphan'` was somebody's until an
  erasure detached it.

- **An admin no longer sees, edits or deletes another admin's experiments.**
  `GET /api/v1/admin/orchestration/experiments` and
  `GET` / `PATCH` / `DELETE .../experiments/:id` read every admin's rows, while
  `run`, `compare` and `verdicts` on the same model already returned a
  cross-user 404 — so one admin could open and **delete** an experiment they
  could not run. All nine handlers in the family — six route files, counting the
  new `claim` below — are now owner-scoped on `createdBy`, the list's `count`
  included, and each declares `ownership: { decidedBy: 'self' }` so the posture
  is readable in the route's own source. Anyone relying on the list being
  install-wide sees fewer rows after upgrading.

  **A row nobody owns is a third case, and it is handled.** `createdBy` is
  `SetNull`, so an experiment whose creator was erased under Art. 17 is retained
  with a null owner. Scoping purely to the caller would have made those
  unreachable by everyone, so the visible set is "mine, plus nobody's" — the
  second half gated on `canRead`'s `'unattributed'` arm, which the default policy
  grants platform staff and a fork narrows by registering a policy rather than by
  editing a route. These are the first core callers of that arm. A new
  `POST /api/v1/admin/orchestration/experiments/:id/claim` lets an admin adopt an
  ownerless experiment so it re-enters the ordinary rules. Only an unowned row can
  be taken: another admin's is a 404, indistinguishable from one that does not
  exist, so the route cannot be used to probe for other admins' experiments, and
  one you already own is a 409. `AiDataset` has the same gap and does **not** get
  this yet.

  The posture matches `AiDataset`, `AiEvaluationSession` and `AiEvaluationRun` —
  the models an experiment reads from and writes to, which every route under
  `orchestration/evaluations` already scopes to their owner — rather than
  `AiAgent` and `AiWorkflow`, which stay admin-global. `AiExperiment` also gains
  an `@@index([createdBy, createdAt])` for the newly filtered list, matching the
  owner-column indexes those sibling models carry. It keeps both branches of the
  clause off a full table scan; it serves the `createdAt` sort as well only on
  the narrow one, since the widened `OR createdBy IS NULL` branch plans as a
  BitmapOr. It is spelled
  as a `createdBy` clause rather than through `subjectScope`, because the default
  policy widens that to every subject for a platform admin: routing this family
  through the seam would have been the admin-global choice, not the owner-scoped
  one. See `.context/auth/authorization.md`.

- **`hasRole()` and `requireRole()` in `lib/auth/utils.ts` now take `UserRole`
  rather than `string`.** `hasRole('Admin')` used to compile and silently
  return false forever; `requireRole('admin')` used to compile and always
  throw. Both are now type errors. **This can break a fork's build** — a call
  passing a `string` variable, or a role name this install does not declare,
  stops type-checking until the value is a member of `USER_ROLES` in the new
  `lib/auth/roles.ts`. Neither function has a caller in Sunrise itself, so the
  breakage lands only on forks that adopted them.

  Listed here because it can break a build, not because these helpers are
  inside the version contract — [`VERSIONING.md`](./VERSIONING.md#covered)'s
  documented-public-API list names `withAuth()` / `withAdminAuth()` from
  `lib/auth/guards.ts` and does not name `lib/auth/utils.ts`. The role
  vocabulary itself is described in `.context/auth/overview.md`; it is
  deliberately not promoted into the contract here, because org roles arrive
  with multi-tenancy and that is the point at which the shape of the seam
  should be decided rather than inherited.

- **The version contract now covers every fork-owned scaffold in `lib/app/`,
  not just the registry-based ones.** [`VERSIONING.md`](./VERSIONING.md#covered)
  states that its Covered list _is_ the public surface and that nothing else is
  covered — and that list named seven of the thirty files in `lib/app/`. So a
  fork that had filled `brand.ts`, `public-nav.ts`, `emails.ts`, `csp.ts`,
  `agent-fields.ts` or any of the other twenty-three was owed no
  breaking-change announcement if we changed them, and had no way to learn that
  from reading the file (#732).

  All thirty are now named, each with the export a fork fills. **This widens
  what Sunrise owes you**: a change to any of them is a CHANGELOG entry and, at
  `1.0`, a MAJOR if it breaks. Widening is deliberate and done now because
  `VERSIONING.md`'s own asymmetry only runs one way — the list can widen in a
  MINOR, and can only narrow in a MAJOR.

  The `lib/app/` half of the list is no longer hand-maintained.
  `tests/unit/versioning-seam-coverage.test.ts` derives it from the directory
  and fails in both directions — a scaffold the list does not name, and a name
  with no file behind it. It classifies by **exclusion**, not by an extension
  allowlist: anything in `lib/app/` that is not a dotfile, a `.d.ts` or a `.md`
  is a scaffold, and a subdirectory counts as one. An allowlist was the first
  attempt and it reproduced the defect one item along — it named five
  extensions, so `lib/app/theme.mts` passed silently, and it read only
  top-level files, so a nested `lib/app/<name>/server/` seam (the shape the
  root ESLint config's own error message recommends) was invisible.
  The seams outside `lib/app/` stay hand-maintained — nothing derives them —
  and the guard says so rather than implying a completeness it does not have.

  **A fork adding its own scaffold under `lib/app/` — file or directory, any
  extension — will fail this test until it adds the entry.** That is the guard
  working: your scaffold is public surface for whoever forks you.

  Three seams **outside** `lib/app/` that were missing are now named: `components/brand/brand-mark.tsx`,
  `app/brand-theme.css` and `prisma/schema/app.prisma`. All three are
  documented elsewhere as fork-owned, and all three were absent from the list
  that calls itself the public surface — so a fork that had filled them could
  have lost its branding on a merge with nothing owed to it.

- **The in-flight Proxy's method sets are now an exhaustive allowlist, and an
  unclassified method fails closed.** `withInFlightTracking` in
  `lib/orchestration/llm/provider-manager.ts` used two `Set`s —
  `TRACKED_METHODS` and `STREAM_METHODS` — and silently forwarded anything in
  neither. Adding a method to `LlmProvider` therefore created a vendor-reaching
  operation that nothing counted, nothing could gate and nothing announced;
  `transcribeStream` had been in exactly that state since it was added, latent
  only because no shipped provider implements it.

  They are replaced by `METHOD_DISPOSITION`, a
  `Record<ProviderMethodName, 'track' | 'trackStream' | 'passthrough'>` whose
  key type is derived from `LlmProvider` itself. **Adding a method to that
  interface is now a type error until somebody classifies it** — a build
  failure at the moment the egress surface widens, rather than a runtime hole
  found later. `transcribeStream` is classified `trackStream` and is counted.
  `listModels` / `testConnection` are `passthrough`, which records the decision
  not to count them rather than leaving it indistinguishable from an oversight.

  At runtime, a function property that is neither classified nor host machinery
  (`constructor` and `Object.prototype` members are forwarded, since test
  runners and `util.inspect` reach for them) throws `ProviderError`
  `unclassified_provider_method` **on access**, not on call — feature detection
  is how such a method gets invoked, so it fails there too.

  **Fork impact:** if you have added a method to `LlmProvider`, `tsc` will fail
  until you classify it. If you have a vendor-reaching method on your own
  provider class that is *not* on the contract, a manager-built instance will
  now refuse it — put it on `LlmProvider` and classify it.

- **`registerProvider()` and `registerProviderInstance()` wrap before caching.**
  Both wrote bare instances straight into the instance cache, so "everything
  `getProvider` returns has been through the Proxy" was true of what the manager
  built and false of what anyone else injected, with no way to tell the two
  apart at the read. Wrapping at the registrars is also the only fix that
  scales: a check at `getProvider` would have to decide whether an arbitrary
  object is already wrapped, which a `Proxy` deliberately makes unanswerable.

  **Fork impact:** `getProvider(name)` no longer returns the object you
  injected — it returns a `Proxy` over it. Calls, spies and `instanceof` all
  still work; object identity (`expect(retrieved).toBe(fake)`) does not. Assert
  on behaviour.

- **The knowledge embedder's fallback chain is now filtered by the
  provider-eligibility seam.** `resolveProvider` in
  `lib/orchestration/knowledge/embedder.ts` walked Voyage → local →
  openai-compatible → bare `OPENAI_API_KEY` without consulting any rule, so an
  org's document text and every search query left through the one path the seam
  could not see. Each arm now calls `isProviderEligible(slug, { task:
  'embeddings', source: 'primary', primarySlug: null })` — reusing `'primary'`
  rather than a new `source`, so a rule already written in a fork covers this
  path for free. A refused arm is skipped and the chain tries the next, the same
  shape as the audio matrix loop. The operator's `activeEmbeddingModelId` pin is
  **not** filtered, on the same line as an explicit `agent.provider`.

  Each provider *type* in the chain is walked in full rather than sampled: a
  refusal skips the row, not the category, so an org that approves `voyage-eu`
  and not `voyage-us` still gets Voyage when both rows are active and the
  refused one sorts first. Shape is checked before policy, so a row that is
  unusable anyway (a local provider with no `baseUrl`) is not recorded as a
  refusal and does not steer the terminal error below.

  Refusing every arm now fails with "No permitted embedding provider", worded
  apart from the pre-existing "No embedding provider configured" — the first
  sends an operator to whoever wrote the rule, the second to the setup wizard,
  and one message could not do both. The arm that wins is logged at `info`,
  because the operator pin is not sticky: five checks drop it through to this
  chain, and the move was previously invisible.

  This does **not** put the embedder inside the provider-manager waist. It still
  runs its own `fetch` and is not counted by the Proxy, because
  `LlmProvider.embed` takes one string and no model or dimension — batching,
  `dimensions`/`output_dimension` and per-call model selection would have to go
  onto that published contract first. That port belongs with the call-time gate;
  the policy half does not need it.

  **Fork impact:** a `registerProviderEligibility` rule that denies everything
  for `source: 'primary'` will now fail knowledge ingestion and search rather
  than silently embedding at whichever provider sorted first. That is the
  intended fail-closed behaviour, but it is a behaviour change for any fork that
  had already registered a restrictive rule. **Read `ctx.task` before assuming
  your rule covers this correctly** — embedding arrives as `'embeddings'`, and a
  rule shaped `ctx.task === 'audio' ? audioRule : chatRule` will run its chat
  allowlist against the embedding chain, refusing an embeddings-only provider
  like Voyage that no chat allowlist would contain. `lib/app/llm-providers.ts`
  now says so at the point a fork writes the rule.

- **`POST /api/v1/admin/orchestration/agents` now requires `provider`.** It used
  to default to `'anthropic'` (`createAgentObjectSchema` in
  `lib/validations/orchestration.ts`), and that default was the same fail-open
  the agent form carried, one layer down and reachable by anything that is not
  the form: the value lands in `AiAgent.provider` as an **explicit** operator
  choice, and `resolveAgentProviderAndModel` never re-filters an explicit
  provider. On an install whose `registerProviderEligibility` rule forbids
  anthropic, a scripted or CLI-authored create — the path the admin UI's own
  `<CliAuthoringHint resource="agents" />` sends operators down — therefore
  pinned a forbidden provider permanently and silently. The design record's Q15
  row names this half explicitly: write-time validation must also cover "writes
  that bypass the form". `model` never had a default, so requiring `provider`
  also removes an asymmetry that was itself the tell.

  **Fork impact:** a create payload that omitted `provider` now gets a 400 with
  `Provider is required` instead of an agent silently bound to anthropic. Add
  the field to any script or seed that relied on the default. `PATCH` is
  unaffected — `updateAgentObjectSchema.provider` is a separate, optional field
  and stays optional, so partial updates that don't mention a provider still
  leave it alone.

- **`AiAgent.provider` lost its column default** — migration
  `20260905093659_drop_ai_agent_provider_default`, a single
  `ALTER COLUMN … DROP DEFAULT`. No backfill, no data movement, no lock of
  consequence; every existing row already holds a real value. This was the same
  fail-open a third layer down, and dropping it is what closes the class: the
  form's `defaultValues`, `createAgentObjectSchema` and the column were three
  independent places able to supply a provider nobody stated.

  The point of doing it in the schema rather than only in Zod is that
  `provider` is now **required in `AiAgentCreateInput`**, so a
  `prisma.aiAgent.create()` that omits it is a compile error rather than a
  silent substitution — the guard is the type-checker, not a test that has to
  remember to look. That immediately found two callers a manual sweep had
  reported as clean (`scripts/smoke/erasure.ts`, `scripts/smoke/export.ts`),
  both of which set `model: ''` while silently taking a pinned
  `provider: 'anthropic'`; both now state `provider: ''` to match.

  The empty string stays meaningful **in the database**: it is the
  dynamic-resolution contract, and on a stock install every one of the 15 seeded
  agents uses it. It is *not* accepted by the HTTP layer — `createAgentObjectSchema`,
  `updateAgentObjectSchema` and `bundledAgentSchema` all require non-empty when
  the field is present. That is deliberate rather than an oversight: the way to
  leave an agent resolving dynamically over HTTP is to **omit** the field, not to
  send `''`. Seeds, which write through Prisma directly, are what create such
  agents in the first place. (One consequence worth knowing, corrected after
  release: an **agent export** bundle containing a system-seeded agent cannot be
  re-imported, because `bundledAgentSchema` requires the value such a row does
  not have — filed as #721. An earlier version of this bullet said *backup*
  bundle, which is wrong: `backup/exporter.ts` filters `isSystem: false` and
  `backup/schema.ts` accepts an empty provider, so backup/restore round-trips
  correctly.)

  **Fork impact:** run `npm run db:migrate:deploy`. Any `prisma.aiAgent.create()`
  in your own code that omitted `provider` will now fail `tsc` — add the field.
  Note `prisma migrate dev` generates four spurious `DROP`s alongside this one
  (the two pgvector HNSW indexes, the GIN/tsvector index and the `searchVector`
  `GENERATED ALWAYS AS` expression); the committed migration has them
  hand-folded out, as the comment block above `AiKnowledgeChunk` instructs.
  `npm run db:drift-check` passes all 9 probes against the applied migration.

### Removed

- **`Account.issuer` and its `@@unique([issuer, accountId])` index, with
  `CREDENTIAL_ACCOUNT_ISSUER` from `lib/auth/constants.ts` — because better-auth
  1.7.3 reverted the identity model they existed for, and Sunrise now runs
  1.7.4.** 0.11.1 added the column so 1.7.1 could sign anyone in; 1.7.3 restored
  the 1.6 identity `(providerId, accountId)` and committed to keeping the core
  schema stable for the rest of v1, so from 1.7.3 on better-auth never writes
  `issuer` — and a `NOT NULL` column nothing writes fails every insert into
  `account`: sign-up, first social sign-in and account linking, while existing
  users keep signing in and nothing in the toolchain says why. Migration
  `20260915180000_drop_account_issuer` drops both; each statement is
  `IF EXISTS`, so a database on which the upstream cleanup was already run by
  hand takes it as a no-op. (Prisma named the index
  `account_issuer_accountId_key`; the upstream recipe's
  `account_issuer_accountId_uidx` never existed here.)
  `tests/unit/prisma/auth-schema-parity.test.ts` now checks the reverse
  direction too — nothing the schema requires may be a column better-auth never
  writes — fed from the Prisma source, because under Prisma 7's compact runtime
  data model better-auth's own init-time check cannot see whether a column is
  required. Closes t-695 (§112).

> **Fork action.** Merging the release brings the migration; nothing to extend
> this time. **If your own seed, smoke or importer writes `issuer` on an
> `Account` row, the merge fails type-check at that write — delete the field.**
> A fork that already relaxed or dropped the column by hand following the
> upstream guide is fine: the migration is a no-op there. Do not re-add the
> column; the parity test fails on it.

### Fixed

- **Editing or refining a section whose heading repeats hit the wrong section.**
  `POST /cleanup/section` and `POST /cleanup/section/refine` took a
  `sectionMarker` and resolved it marker-first, but markers are human-facing
  labels and repeat within a document — two `## Introduction` headings, a
  transcript's recurring speaker turns, the `(preamble)` label. The inline
  editor sent the marker, so editing the second of two identically-marked
  sections addressed the first: refine proposed a rewrite of the wrong body
  with no fingerprint guard to catch it, and save 409'd against a different
  section's fingerprint, after which "Keep mine" spliced the draft over that
  other section. Both routes now take `sectionId` — the `detectSections` id,
  which folds in the section index and is therefore unique — and no longer
  accept a marker as an address. **Breaking for direct API callers:** send
  `sectionId` (from the section list) instead of `sectionMarker`; the refine
  response now carries both `sectionId` and the resolved `sectionMarker`.
  Revision and pending-change records keep `sectionMarker` as a display label,
  now always the resolved section's own.

- **Every install logged two authorization warnings about a resolver that does
  not exist.** `canRead`'s `'unattributed'` arm answers two questions — "a
  resolver named this row and could not attribute it" and "may this caller read
  rows of this kind that nobody owns at all?" — and the default policy's
  diagnostic is written for the first: it says `"a route named a resource with no
  ownerId"` and tells you to give the resolver an `ownerId`. Since the
  experiments and datasets routes started asking the second, every install
  emitted one line naming `experiment` and one naming `dataset`, pointing at a
  fix impossible to apply. The arm now carries which question is being asked, and
  only the resolver one is diagnosed. A resolver returning a kind with **no id**
  still warns — narrowing the warning on that instead was tried and reverted,
  because that is exactly the misconfiguration the diagnostic exists for.

- **An imported event subscription could reach a destination nothing had
  validated** — two ways, and the second is quieter than the first — a server-side request forgery reachable by following
  the backup importer's own instructions. `backup/schema.ts` accepted the
  bundle's `url` with no check at all, and `updateWebhookSchema.url` is
  `.optional()`, so the `isSafeProviderUrl` refine only ran when a patch
  *carried* a URL. The importer writes the row inactive with an empty secret and
  tells the admin to "set the signing secret and re-enable manually" — a
  `PATCH { isActive, secret }` that never reaches the refine. Import a bundle
  naming `169.254.169.254`, do as instructed, and every subscribed event is
  POSTed to cloud metadata from inside the deployment.

  The **email** channel beside it was worse: `emailAddress` had no validation at
  all, the importer honoured the bundle's own `isActive`, and email delivery
  needs no secret. A bundle could therefore stand up a **live** subscription
  mailing every matching event — full payload, from the deployment's own verified
  sender — to an address of the bundle author's choosing, with no warning in the
  import result and no second step required.

  **The destination is now checked where the request is made**, in
  `attemptWebhookDelivery`, rather than by guarding every write that could make a
  bad row live. Two earlier attempts did the latter and both were walked around:
  a lone `PATCH { secret }` armed `POST /webhooks/:id/test`, which fetches the
  stored URL and requires no `isActive`; and the whole check sat inside a
  `nextChannel === 'webhook'` branch, so flipping a row to the email channel,
  activating it, and flipping back reached live dispatch without any patch ever
  carrying `isActive: true` or a `url`. Guarding writes means guarding a list of
  state transitions, and the list was wrong twice. A check at the point of use
  cannot be reached around, because it does not care how the row came to look
  like this. The write-path refines stay for fast feedback; `/test` checks too.

  **Why this matters now, on installs where it grants nothing.** Today an admin
  is the platform operator, so a webhook aimed at the deployment's own network
  reaches infrastructure they already administer. Under multi-tenancy an org
  admin is not the operator and the identical request crosses an isolation
  boundary into the platform's network. This is the groundwork feature for that
  capability, so that is the reader it is written for.

  Closed at both ends. The importer validates each destination per row and skips
  the offending subscription with a warning (per row rather than in the schema,
  so one bad address cannot discard the agents, capabilities, workflows and
  settings in the same restore), forces email rows inactive as webhook rows
  already were, and warns for both. The PATCH route additionally revalidates a
  stored URL when a patch **activates** a subscription, which covers rows
  imported before those checks existed. Deactivating a bad subscription is
  deliberately still permitted — a guard that blocks remediation is worse than
  the hole it closes.

  Pre-existing; found while documenting why the dispatcher deliberately has no
  destination allowlist, in the course of writing a comment that claimed this
  path was already closed.

- **A workflow `chat_turn` step put the database's host and port on the
  execution row.** `engine/executors/chat-turn.ts` forwarded every error out of
  `resolveAgentProviderAndModel` verbatim, but that catch also wraps a Prisma
  failure in `pickActiveProviderCandidates` and a throw from
  `getDefaultModelForTask`. With the database unreachable, `Can't reach database
  server at <host>:<port>` became the `ExecutorError` message — persisted on the
  execution and rendered in the executions list and the trace viewer. Now
  narrowed to `ProviderError` — the base class of the errors this call path
  defines — matching the fix `#717` made in the sibling `agent-call.ts` executor
  and missed here. `agent-call.ts` is widened to the same predicate in the same
  change, so the two executors cannot disagree about one resolver call. The
  original error is now logged before it is dropped: the generic arm hides it
  from the execution row, and nothing else reads `ExecutorError.cause`, so
  without a log line the diagnosis was destroyed rather than merely hidden. Both are additionally
  prefixed with the agent slug, because in a multi-step workflow `step.id` alone
  left an operator mapping it back to an agent by hand.

  Narrow — admin-only audience, only while the database is down — but it is the
  deployment's own infrastructure, and the neighbouring executor already had the
  fix. The predicate is `ProviderError`, not the two resolver classes
  specifically, so `NoDefaultModelConfiguredError` still reaches the operator
  with its remedy ("Save one in Admin → Settings → Default models") — it is the
  likeliest benign cause here, and suppressing it would trade a leak for a dead
  end.


- **The agent form no longer writes fields the operator did not author.** This is
  the change the rest of this group turns on, and it is worth stating as a rule
  rather than a fix: the form used **one value as both the preview of what the
  runtime would resolve and the payload of what the operator decided**. Every
  symptom below followed from that conflation.

  `getEffectiveAgentDefaults` pre-fills `provider` / `model` with what the
  runtime *would* pick when the row itself is empty, and that preview was then
  submitted as an explicit choice. So an admin fixing a typo in an agent's
  instructions silently converted it from "resolve a provider per turn" to
  "permanently pinned to whatever was previewed" — with a policy-forbidden
  provider under a fork's eligibility rule, and with a merely-unintended one on
  any install at all.

  **This is the normal path, not a corner.** On a stock seeded install *all 15*
  agents ship `provider: ''`, so every one of them was one unrelated save away
  from being pinned.

  On edit the form now sends `provider` and `model` only when the operator
  actually changed them (react-hook-form's `dirtyFields` is the authorship
  test), and never sends `kind`, for which it renders no control. Picking a
  provider explicitly still writes it — that is a human decision and the seam's
  whole design is to honour those. Picking a provider does **not** implicitly
  author a model: the form pre-selects a plausible one for display, and a value
  the form chose is precisely what it now refuses to submit. The agent keeps
  resolving its model per turn until someone selects one, and the Model field
  says so when the newly-picked provider has no matrix rows. On create both are
  required, because a new agent has no row to inherit from.

  Two consequences worth calling out. An inheriting agent stays editable when
  nothing resolves — previously the required-field check made every seeded agent
  unsavable for an admin who had not set an API key yet. And a version restore
  can no longer pin anything, because a restore authors nothing.

- The agent form turned a provider-eligibility **denial** into a forged operator
  decision. `components/admin/orchestration/agent-form.tsx` seeded its provider
  field with `(agent?.provider ?? '') || effectiveDefaults?.provider ||
  'anthropic'` and fed that into `defaultValues`, so it was **submitted, not
  merely displayed**. When a fork's `registerProviderEligibility` rule permitted
  nothing for `source: 'primary'` — by denying everything, or by throwing, which
  fails closed to the same empty set — `getEffectiveAgentDefaults` returned an
  empty provider, the empty string was falsy, and the chain fell through to the
  literal. An admin who opened **Agents → New** and never touched the Provider
  field saved `anthropic` as an **explicit** `agent.provider`, which
  `resolveAgentProviderAndModel` deliberately never filters because it is meant
  to be an operator's recorded decision. The agent was then permanently bound to
  a forbidden provider, the seam could never correct it, and nothing errored at
  any point — a fail-closed control converted to fail-open by a UI default. The
  edit page had the same path for a currently-inheriting agent, differing only
  in that it offered to "lock this agent to" the value.

  **The literals are gone from both chains** — provider and model — rather than
  the empty case being special-cased. `(provider: '', inheritedProvider: true)`
  was already an unambiguous "nothing to inherit" signal needing no new field;
  the defect was callers `||`-ing past it. A hardcoded vendor as a UI fallback
  is wrong independently of tenancy: it names a specific vendor in a template
  every fork inherits, and it fires exactly when resolution found nothing, which
  is when guessing is least defensible. The same two literals had already been
  retired from the setup wizard's agent draft for the same reason (the
  `sunrise.orchestration.setup-wizard` v1 → v2 key bump). With nothing
  resolvable the Select shows its placeholder and a hint saying the value would
  be pinned permanently, and `agentFormSchema`'s existing `min(1)` blocks the
  save.

  Not addressed, and not a regression: the dropdown still lists every configured
  provider, so an operator can pick a denied one by hand. **This is a different
  thing from the `Changed` entry above** — that one makes the API *require* a
  provider rather than choosing one for the caller; neither checks the chosen
  value against the eligibility rule. Doing so needs a write-time `ctx.source`
  the seam does not have, because an operator choosing is not Sunrise choosing
  and a fork may legitimately permit one while denying the other. Validating an
  operator's choice against per-org policy therefore stays per-org work, as the
  Q15 row of `.context/architecture/multi-tenancy-design.md` already records.
  What both changes do is stop a *denial* being laundered into a choice nobody
  made.

- Submitting the agent form with a required field empty was a **silent no-op**.
  `provider` and `model` rendered no inline error and `handleSubmit` had no
  `onInvalid` branch, so an operator on the General tab clicked Create and
  watched nothing happen, with no indication that the blocking fields were on
  the Model tab. The form-level banner now names them, grouped by the tab they
  live on and labelled from the agent field registry
  (`Cannot save — these fields need attention. Model: Provider, Model`), and
  both fields render their own message. Pre-existing, but reachable far more
  often once the form stopped inventing a provider.

- **Restoring a version blanked an inheriting agent's provider, then demanded
  one.** The restore `reset({...})` wrote `provider: fresh.provider` raw, but a
  restore returns the *row's* values and a system-seeded agent's row holds `''`
  — the dynamic-resolution contract, not an absence of configuration. So the
  Select went blank, the new "no provider could be resolved" hint appeared
  (false: resolution had succeeded on that same page seconds earlier), and the
  `onInvalid` branch then blocked the save until the operator pinned a provider
  onto an agent designed to resolve one per turn. That is the defect this
  release fixes, reached from the other direction. The restore path now runs the
  same resolution chain as mount.

- **An agent whose `kind` was neither `chat` nor `judge` could never be saved.**
  `AiAgent.kind` is a free `String` column and `prisma/seeds/017-case-generator-agent.ts`
  seeds `kind: 'generator'`, but the agent form modelled it as
  `z.enum(['chat', 'judge'])` — fewer states than the domain. The agents list
  returns every kind when unfiltered, so an admin could open
  `eval-case-generator` and get a form that failed validation on a field with no
  control anywhere on screen. It failed silently before; the new banner made it
  worse by naming a field the operator cannot find.

  The form renders no control for `kind`, so it now says nothing about it: it
  accepts whatever the row holds, and omits `kind` from the PATCH body on edit
  under the general rule below. (An earlier draft of this entry claimed the API's
  PATCH schema carried the same enum and would reject the echo with a 400. That
  was wrong — `updateAgentObjectSchema` declares no `kind` key at all, and
  `validateRequestBody` uses a non-strict `parse`, so an echoed `kind` was being
  silently stripped, not rejected. The behaviour is right; that reason was not.)

- **Restoring an agent version left the form permanently unsavable.** The
  `reset({...})` behind the Versions tab omitted ten fields — `kind`,
  `personaMode`, `voiceMode`, `guardrailsMode`, the three `enable*Input`
  booleans, `profileId`, `persona` and `guardrails` — and react-hook-form's
  `reset(values)` replaces form state wholesale rather than merging, so each
  became `undefined`. Seven are required enums or booleans, so every save after
  a restore failed the resolver. It went unnoticed because the failure was
  completely silent: the button did nothing at all. Surfacing it is what the
  `onInvalid` branch above did on its first outing. A source-parity test now
  fails, naming the missing fields, if the schema and the restore handler drift
  apart again — and throws rather than passing vacuously if its anchors stop
  matching.

- `VERSIONING.md`'s public-surface list named the tenancy seam as `TENANCY_MODE` +
  `lib/tenancy/client.ts` — a file that has never existed. The covered seam is, and
  always was, `TENANCY_MODE` + the `lib/db/client.ts` chokepoint. Forks that went
  looking for `lib/tenancy/` were chasing a phantom module.

- **Ticking "Clean up before chunking" on a PDF upload looked like it did
  nothing.** The extraction-review modal opened exactly as it does without the
  box, with a `Confirm & Chunk` button — the cleanup only revealed itself one
  click later, when confirm redirected to the cleanup chat. The modal now carries
  the flag (`PdfPreviewData.runCleanup`, a new required field on that exported
  interface), shows a "Clean up before chunking is on" notice, and labels the
  button `Confirm & Clean Up`. Server behaviour is unchanged.

- **The LLM half of Document Clean Up had never worked on a default install.**
  `rewrite_with_llm`, `rewrite_section_with_llm` and
  `POST /cleanup/section/refine` all read `provider`/`model` off the agent row
  and bailed with `agent_misconfigured` when either was empty — but the cleanup
  agent is seeded with both empty **by design**, so it inherits whatever the
  install is configured with. All three now resolve through
  `resolveAgentProviderAndModel`, the same seam the chat loop uses, and the
  refusal that remains (genuinely no provider configured) says so in words the
  agent can relay.

- **The cleanup agent is now pinned to a model chosen for the job, and its
  prompt is kept current.** The seed pins the strongest tool-using model the
  install can actually reach rather than inheriting the global default chat
  model, never overwriting an admin's own binding (it fills only rows where both
  fields are still empty). The system prompt now tells the agent to read before
  acting and verify after, and states what each tool cannot do — the two wrong
  tool choices seen in practice were both cases of a tool's limits being
  invisible from its name. Re-seeding refreshes the prompt only while
  `systemInstructionsHistory` is empty, so a prompt an admin has edited is never
  clobbered.

- **Document Clean Up applied roughly one of every N mutations the agent ran in
  a batch, and reported errors for the rest.** The chat tool loop dispatches a
  turn's tool calls in parallel, so an agent answering "yes, proceed" to a
  five-step cleanup plan fired five mutating capabilities at once. Each read the
  same `processedContent` and wrote back its own whole-document result — last
  write wins, four mutations silently discarded — and the concurrent
  `max(version)+1` revision allocation collided on the `(documentId, version)`
  unique index, so two of the five also failed outright and the agent relayed
  the raw Postgres error as "there was an error processing this step". Every
  cleanup mutation now reads, transforms and writes inside one transaction
  holding a `SELECT … FOR UPDATE` row lock on the document
  (`mutateCleanupContent`), so a parallel batch queues and composes: each
  transform sees the previous one's output. New `npm run
  smoke:cleanup-concurrency` fires five capabilities concurrently against a real
  database and fails if any mutation is lost or any version collides.

## [0.11.2] — 2026-08-31

> **Alpha release.** Sixteenth tagged Sunrise release. **PATCH bump** — a
> developer-experience patch, and the first cut since 0.11.1 that changes no
> runtime behaviour at all. Everything here is toolchain: the local lint/format
> caches, the CI lint job, and a coverage gate that was quietly not applying to
> a whole class of file. No migration, no schema change, no public API change.
>
> ## What a fork has to do
>
> **Nothing is required, but read item 3 if you have `.mjs` files.**
>
> **1. Your lint and format caches moved to the repo root** (#677). They were
> under `.next/cache/`, which meant `rm -rf .next` — the reflex fix for any
> stale-build symptom — silently destroyed them and bought you a cold run
> later, somewhere else. They are now `.eslintcache` and `.prettiercache`, both
> gitignored and dockerignored, and `npm run clean:cache` clears them
> deliberately. Measured on a 4,414-file fork: a cold `npm run lint` is 5.5
> minutes against 2.5s warm. **If you own your own `ci.yml`**, update the lint
> job's `actions/cache` paths to match, or CI pays for a cold run forever
> without ever failing.
>
> **2. `CI_LINT_CHUNKS` is available if your lint job OOMs** (#687). It defaults
> to `1`, which is exactly the whole-tree `eslint .` you already run, so doing
> nothing changes nothing. It exists for after `CI_NODE_HEAP_MB` runs out of
> room — a private `ubuntu-latest` is an 8GB box, so ~6144 is the ceiling, and a
> cap above physical RAM turns a clean V8 abort into an OS OOM kill. `npm run
> lint:ci` runs the same file set as N sequential eslint processes, so the job's
> peak is the largest chunk rather than the whole tree. Measured on a
> 4,527-file fork at cap 6144, cold: 1 chunk **6.36GB, OOM**; 4 chunks 5.20GB,
> fine. Raise it when lint aborts with **exit 134**:
>
> ```bash
> gh variable set CI_LINT_CHUNKS --body 4
> ```
>
> The cost is wall-clock, not money — every chunk rebuilds the ~2.6GB TypeScript
> program, which took that fork's cold lint from 1m23s to 6m51s and left warm
> runs unchanged. `.github/workflows/lint-memory-probe.yml` re-measures the
> table on your own runner; a laptop cannot, since three runs of one identical
> command there spanned 1.31GB.
>
> **3. `.mjs` files are now covered by the per-file 80% coverage floor, and were
> not before.** This is the one item that can newly fail a PR of yours. The
> scoped test runner filtered changed paths to `.ts`/`.tsx`, so every `.mjs` in
> the tree bypassed the gate #647 added — silently, which is the failure mode
> that runner exists to prevent. If your fork has `.mjs` under a path coverage
> does not exclude, the first PR that touches one will now be held to 80%. Two
> upstream files that would otherwise have been caught by this are excluded
> deliberately in `vitest.config.ts` — `scripts/spikes/**`, and
> **`lib/app/eslint.config.mjs`, the fork-owned ESLint seam**, so that editing
> your own seam cannot fail a coverage gate on a file Sunrise ships empty.
>
> **4. Two new workflow files arrive; neither needs anything from you.**
> `pr-cache-cleanup.yml` (#681) deletes the Actions caches a closed PR leaves
> behind, which otherwise sit against the repo's cache quota until they age out,
> evicting entries `main` still wants. `lint-memory-probe.yml` (#687) is
> dispatch-only and gates nothing. Called out because the first is the kind of
> file a fork notices while auditing workflow permissions: it declares top-level
> `permissions: {}` and grants `actions: write` to its single job, because
> deleting a cache entry is the one thing it does. It is gated to same-repo pull
> requests, since a fork PR's token is read-only and cannot be granted that
> scope — deliberately **not** solved with `pull_request_target`, which would
> hand a privileged token to a workflow triggered by an untrusted branch.

### Added

- **`CI_LINT_CHUNKS` — a repo variable that lowers what lint *needs*, once
  raising `CI_NODE_HEAP_MB` has run out of room.** Knob 2 raises the ceiling;
  this is the lever for after the ceiling becomes the machine, since a private
  `ubuntu-latest` is an 8GB box and a cap above physical RAM turns a clean V8
  abort into an OOM kill. `npm run lint:ci`
  (`scripts/ci/chunked-lint.mjs`) lints the same file set as N sequential
  eslint processes, so the job's peak is the largest chunk rather than the whole
  tree — verified against this tree as exactly what `eslint .` lints, 2,340
  files, none lost or gained. (It enumerates *tracked* files via `git ls-files`;
  a CI checkout has nothing untracked, so the two runs are identical there.) **Defaults to 1 — exactly today's whole-tree `eslint .`** — because base
  Sunrise has never approached its heap ceiling and each chunk re-pays the ~2.6GB
  TypeScript Program. A downstream fork of 4,527 lintable files peaked at 6.36GB
  and OOM'd at a 6144 cap; at 4 chunks it completes at 5.20GB. Raise it with
  `gh variable set CI_LINT_CHUNKS --body 4` when lint aborts with exit 134.
  Sequential chunks in one job rather than a job matrix, because Actions bills
  per job rounded up to the minute and a fan-out pays N checkouts and N
  `npm ci`s for setup it throws away. `npm run lint` is unchanged for local use.
  A dispatch-only `lint-memory-probe.yml` re-measures the table on your own
  runner. See [`.context/architecture/ci.md`](./.context/architecture/ci.md)
  Knob 4.

### Fixed

- **`.mjs` files bypassed the per-file coverage floor entirely.** The scoped
  test runner's `coverageTargets` filtered changed paths to `.ts`/`.tsx`, so
  every `.mjs` in the tree fell out of the ≥80% per-file gate #647 added —
  silently, which is the failure mode that runner is written against.
  `scripts/ci/**` is deliberately *not* excluded from coverage, so
  `scripts/run-capped.mjs`, `scripts/dev-server.mjs` and the new
  `scripts/ci/chunked-lint.mjs` are ordinary unit-tested tooling the gate simply
  could not see; the fork that found it measured a new `.mjs` at 78.66% lines
  with `/pre-pr` reporting PASS. Widening the filter made two structurally-0%
  files reachable, so both are now named in `vitest.config.ts`'s
  `coverage.exclude`: `scripts/spikes/**`, and — load-bearing for forks —
  `lib/app/eslint.config.mjs`, the fork-owned ESLint seam Sunrise ships as
  `export default []`, which a fork must be able to edit without failing a
  coverage gate.

## [0.11.1] — 2026-08-25

> **Alpha release.** Fifteenth tagged Sunrise release. **PATCH bump** — a
> same-day hotfix. 0.11.0 shipped better-auth 1.7.1 without the column that
> version requires, and took sign-in down for **every** user on **every**
> provider: Google and email/password alike. Nothing about it was visible from
> inside the codebase, and it passed a green test suite, a green CI run and a
> successful deploy on its way out.
>
> ## What a fork has to do
>
> **Take this before anyone tries to log in.** If you are on 0.11.0, new
> sign-ins are failing right now. Existing sessions are not — session validation
> never reads `account` — so the damage is bounded to people logging in, which
> is also why it can go unnoticed for a while.
>
> **Applying the migration is the whole upgrade** if you run stock Sunrise.
> Deployments that run migrations for you (Vercel, the #583 Docker migrator)
> need nothing further.
>
> **If you configured a social provider other than Google, read the fork note
> below before you deploy** — the migration deliberately refuses to guess that
> provider's issuer, and a refusal leaves a failed migration that blocks every
> later deploy until it is cleared.
>
> **Your sync merge should also stop failing its own coverage gate** ([#671]).
> That was Sunrise's debt being billed to you, and the floor now measures what
> you wrote rather than what the merge carried in.

### Fixed

- **Sign-in was broken in 0.11.0 for every user — Google *and* email/password.**
  0.11.0 bumped better-auth 1.6.29 → 1.7.1 ([#665]), which re-keyed account
  identity from `(providerId, accountId)` to `(issuer, accountId)`, but the
  `Account` model was never given the new `issuer` column. Every 1.7 sign-in
  path selects it, so both flows failed closed against a 0.11.0 database: the
  Google callback threw `Unknown argument 'issuer'` out of
  `findAccountOwnerByKey`, and email/password sign-in failed on the same missing
  column. Existing sessions were unaffected — session validation never reads
  `account` — so the failure was confined to new sign-ins. Local `.test`
  development did not catch it because `.test` domains cannot be used with
  Google, and a stale `node_modules` was still serving 1.6.29.
- **A fork's sync merge no longer fails `npm run test:changed:coverage` on
  Sunrise's own coverage debt** ([#671]). The per-file 80% floor asks "is what
  you changed tested" — but on a sync merge the fork changed nothing, so it was
  demanding a fork either fail its own pre-PR gate or write tests for platform
  files `CUSTOMIZATION.md` asks it not to diverge on. Measured against 0.11.0:
  6 such files syncing from v0.9.0, ~15 from v0.7.0, ~16 from v0.5.0. The floor
  now lands on what the branch **authored** (its own first-parent, non-merge
  commits, plus staged and working-tree files); test *selection* still uses the
  whole diff, so a merge that breaks upstream's tests still fails. An ordinary
  feature branch has no merges and is gated exactly as before, and the run
  prints `not authored here N` rather than narrowing in silence.
- `scripts/ci/check-client-env-delivery.ts` had no test — the one exception to
  `scripts/ci/`'s 24-of-24 convention, and it shipped in the same release as the
  check that flags exactly this shape. Now covered at the wiring level.
- `scripts/db/**` joins `scripts/smoke/**` in the coverage `exclude`. Both are
  CLI entrypoints that talk to a live database; nothing imports them, so they
  are absent from a full coverage run entirely and surface at 0% only when a
  scoped run forces them in. `*-assertions.ts` stays gated in both trees.

### Added

- `Account.issuer` (`String`, required) with `@@unique([issuer, accountId])`,
  matching better-auth ≥ 1.7. `issuer` is the authority that vouched for the
  subject — `local:credential` for email/password, the verified OIDC issuer
  (`https://accounts.google.com`) for Google, `local:oauth:<encoded providerId>`
  for an OAuth2 provider with none of its own. `providerId` remains a column but
  is local configuration and is **no longer an identity key**. Migration
  `20260825120000_add_account_issuer` backfills existing rows.
- `CREDENTIAL_ACCOUNT_ISSUER` in `lib/auth/constants.ts` — the issuer any code
  writing a credential `Account` outside better-auth must set.

> **Fork action.** Applying the migration is enough if you run stock Sunrise
> (Google and/or email/password). **If you configured any other social provider,
> extend `20260825120000_add_account_issuer` before deploying** — it raises on a
> `providerId` whose issuer it does not know rather than guessing one, because a
> wrong issuer does not fail loudly, it just strands those users at the login
> screen. It also raises if two rows would collide on `(issuer, accountId)`.
> Either abort leaves the migration recorded as failed, so every later deploy
> stops with P3009 until you clear it with
> `prisma migrate resolve --rolled-back 20260825120000_add_account_issuer` (on
> Neon, prefix `PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK=true`) — worth knowing if
> your platform runs migrations as part of the deploy. Adding a provider *after*
> the migration has run needs no change at all; never edit an applied migration.
> See [`.context/auth/oauth.md`](./.context/auth/oauth.md#account-identity-issuer-accountid).

[#665]: https://github.com/human-centric-engineering/sunrise/issues/665
[#671]: https://github.com/human-centric-engineering/sunrise/issues/671

## [0.11.0] — 2026-08-25

> **Alpha release.** Fourteenth tagged Sunrise release. **MINOR bump** — the
> fork-friction release. Every defect here was found by merging a real fork or by
> building a real container image; none of them was visible from inside the
> codebase, and several passed a green test suite while shipping.
>
> ## What a fork has to do
>
> **BREAKING: three env vars are removed.** `NEXT_PUBLIC_APP_NAME`,
> `NEXT_PUBLIC_LEGAL_NAME` and `NEXT_PUBLIC_APP_DESCRIPTION` no longer do
> anything. Move the values into `lib/app/brand.ts`. If you miss it, a boot
> warning names each variable still set, so the migration announces itself rather
> than quietly reverting your brand to "Sunrise".
>
> **Then pin what you filled**, as for any seam — `tests/unit/lib/app/defaults.test.ts`
> asserts each one ships empty, so its `lib/app/brand.ts` row fails the moment you
> set a value. Change the row rather than deleting it; see the FORK NOTE at the
> top of that file.
>
> **If you have files under `/app` or `/framework`**, declare those tiers in
> `lib/app/reserved-tiers.ts` and pin that row in `defaults.test.ts` too. That is
> the fix for the two 0.10.0 tests four of the five known forks failed on merge —
> including on the `/framework` rows, which the issue had assumed were safe
> because a leaf fork does not use them, but Daybreak is the framework-layer fork
> and fails exactly those.
>
> So: **two edits if you only rebrand, four if you also occupy a tier.** Measured
> by doing it, not estimated. Nothing else in the release asks anything of a fork.
>
> **No migration.** Zero migrations and no `prisma/schema/` change since 0.10.0,
> so the code side is a plain `git merge v0.11.0`.
>
> ## Read this if you deploy with Docker
>
> Two defects were invisible from inside the codebase and showed up only in a real
> container build. Brand identity reached no build at all, so a fork with its legal
> entity correctly configured still shipped `© <year> Sunrise` in both footers —
> proved by building 0.10.0, where the configured name appears zero times and
> "Sunrise" 74 times in the server bundle. And eight of nine `NEXT_PUBLIC_*`
> variables had no delivery path, so **analytics and error reporting were off on
> every self-hosted deploy regardless of configuration**, with no error, nothing
> above `debug`, and nothing visible in CI. Both are fixed, and both are now
> guarded so the class cannot return silently.

### Added

- **`lib/app/brand.ts` — brand identity as committed code** (issue [#661]). A
  fork-owned scaffold exporting `appBrandName`, `appBrandLegalName` and
  `appBrandDescription`, all `null` upstream, read by `lib/brand.ts`. Vanilla
  Sunrise is byte-for-byte unchanged; a fork sets three values in one committed
  file and every brand surface follows — page titles, both footers, the header
  `<BrandMark>`, the root meta description, and every transactional email.

  Note `appBrandDescription` reaches fewer surfaces than you might expect: every
  shipped *page* and route-group layout declares its own `description`, so the
  root fallback is what `app/not-found.tsx` and the root `error.tsx` /
  `global-error.tsx` serve — the 404 and error pages — plus any page a fork adds
  that declares none. Worth setting: those are precisely the pages nobody thinks
  to check.

- **`lib/app/reserved-tiers.ts` — a fork declares which reserved tiers it occupies**
  (issue [#660]). Ships `[]` upstream, so `tests/unit/reserved-fork-tiers.test.ts`
  runs all five rows against Sunrise itself exactly as before.

  That test enforces "Sunrise core creates nothing under the `/app` and
  `/framework` tiers" by asserting the directories are empty. Upstream that is the
  promise being kept. In a fork the same directories are the space the fork was
  *told* to fill, so the assertion is unsatisfiable and the failure message blames
  core for files core never created. **Four of the five known forks fail it on
  `git merge v0.10.0`** — and not only on the `/app` rows: Daybreak is a
  framework-layer fork and fails the two `/framework` rows for the same reason, so
  this was never a leaf-fork-only concern. `reserved-fork-tiers.test.ts` is in
  `ALWAYS_RUN_TESTS`, so a fork's suite is red from the merge commit onward until
  it edits a Sunrise-owned test file. (`layout-metadata.test.ts` is added to that
  list by this release — on v0.10.0 it surfaces only in a full run, not in a
  scoped pre-flight.)

  Declaring subtracts only the tiers you occupy, so the rest keep guarding. The
  test rejects a name that is not a reserved tier — a typo would otherwise read as
  a working declaration while the row it was meant to silence still failed — and
  fails if you declare a tier you have left empty, so the declaration is
  self-cleaning rather than accumulating.

- **`npm run check:client-env` — a delivery guard for client variables** (issue
  [#662]), wired into `npm run validate`. Scans the source for
  `process.env.NEXT_PUBLIC_*` and fails when one lacks an `ARG`/`ENV` pair in the
  `Dockerfile` or a build arg in `docker-compose.prod.yml`.

  It keys on **"is it `NEXT_PUBLIC_`"** rather than "is it required", which is what
  the old hand-maintained list got wrong. The scan is also co-extensive with what
  Next actually inlines: the compiler needs the static `process.env.NEXT_PUBLIC_X`
  form, so anything the regex misses the compiler misses too and was never
  delivered anyway. Bracket-access reads are reported separately, since a build arg
  cannot help them.

  Fork-tolerant by design: a missing `Dockerfile` or `docker-compose.prod.yml` is
  skipped rather than failed, so a fork that deploys only to a dashboard platform
  is not handed one more core check it cannot satisfy.

### Changed

- **`tests/unit/app/layout-metadata.test.ts` derives its module list instead of
  hand-listing it** (issue [#660]). The list was seven literal module specs behind
  a `length >= 7` staleness floor, and both halves were wrong. It was **already
  incomplete upstream** — `(public)/contact`, `(public)/privacy` and
  `(public)/terms` all export metadata and none were listed, so the floor guarded a
  list that had never been complete. And it was **unfixable in a fork**: deleting
  the placeholder About page, which `CUSTOMIZATION.md` §6 explicitly invites and
  two forks have already done, produced an unresolvable import rather than an
  assertion failure, after which removing the dead row broke the floor. Reading
  `app/` off disk takes the modules actually checked from 7 to **76** — 87 route
  modules are discovered, of which 76 export a static `metadata` object — and
  retires the floor, since a derived list cannot go stale. The remaining 11
  include four that use `generateMetadata`, which needs route params and a live
  database; the hand-listed version did not cover those either, and the test says
  so rather than counting them.

  Two rows are now fork-aware. The brand-leak row skips a route module that
  re-exports from a tier declared in `lib/app/reserved-tiers.ts` — metadata reached
  through a fork's own tier is its copy, not a leak of ours — and it is
  deliberately the only row exempted: the starter-template row runs everywhere,
  because no fork means to advertise a starter template. Measuring the forks says
  that split is right, since two of them are shipping exactly that text today from
  an About page they never rewrote. The title-doubling row now respects Next's own
  `title.absolute` semantics, which opt a page out of the parent template — a fork
  that ships its own home page commonly uses it, and the row was unsatisfiable for
  them.

### Removed

- **BREAKING: `NEXT_PUBLIC_APP_NAME`, `NEXT_PUBLIC_LEGAL_NAME` and
  `NEXT_PUBLIC_APP_DESCRIPTION`** (issue [#661]). Setting them now does nothing;
  brand identity comes from `lib/app/brand.ts`.

  **To upgrade:** move the three values from your `.env` into `lib/app/brand.ts`
  and delete the env vars. That is the whole migration.

  These are removed rather than deprecated because they were never a working
  mechanism with a gap in it. `NEXT_PUBLIC_*` is inlined by the compiler at build
  time, `.dockerignore` excludes `.env` and `.env.*`, and the Dockerfile forwards
  only the four build args whose absence *fails* the build — the brand vars are
  optional, so their absence was silent. On a container build they delivered
  nothing at all, and every affected fork was already shipping `© <year> Sunrise`
  while believing itself configured. Keeping them as a fallback would have meant
  documenting, in five files, an escape hatch that silently fails on the
  deployment path most forks use.

  A deploy-time-varying brand — a staging name distinct from production — is no
  longer supported. That case was already broken everywhere except Vercel.

### Fixed

- **`NEXT_PUBLIC_*` variables now reach a container build** (issue [#662]). Eight
  of the nine could not, so **analytics and error reporting were off on every
  self-hosted deploy regardless of configuration** — no error, nothing above
  `debug`, and nothing visible in CI.

  `NEXT_PUBLIC_*` is inlined by the compiler during `next build`; setting one on a
  built image does nothing, and `.dockerignore` excludes `.env` and `.env.*`, so a
  build arg is the only channel. The Dockerfile's own comment stated the rule that
  produced the gap — *"required for Next.js build and environment validation"*,
  i.e. **forward what fails the build**. That is right for every variable except
  the class whose absence fails *silently*: client vars are all optional, so
  exactly one was forwarded, and only because it happened to also be required.
  Server-side secrets were never affected — they are runtime reads that `env_file`
  supplies, and they must not become build args.

  The eight are now wired through `Dockerfile`, `docker-compose.prod.yml` and CI,
  and `NEXT_PUBLIC_SENTRY_DSN` / `NEXT_PUBLIC_COOKIE_CONSENT_ENABLED` are
  registered in `lib/env.ts`, having been read straight from `process.env` and
  declared nowhere.

- **Blank environment values are treated as unset.** Found by building the image
  rather than by any test: a Dockerfile `ENV VAR=$VAR` whose `ARG` was not passed
  materialises as the **empty string**, and Zod's `.optional()` accepts `undefined`
  but rejects `''`. Wiring the client vars therefore broke `next build` outright
  for anyone who had not set all nine — which is every fork — on `"Invalid URL"`
  for the two `.url()` hosts. `lib/env.ts` now drops blank values before parsing.

  **Scoped to `NEXT_PUBLIC_*` deliberately.** Blank-is-unset is right where Docker
  gives no way to distinguish the two, and wrong everywhere else: applying it to
  the whole environment would have turned `SIGNUP_MODE=""` — what a deploy
  template produces from an unset source — from a boot refusal into a silent
  `.default('open')`, so an invite-only deployment would have come up accepting
  public signups. `TENANCY_MODE`, `MCP_SESSION_MODE` and `CAPABILITY_BINDING_MODE`
  had the same exposure. Server vars still fail loudly on a blank.


[#660]: https://github.com/human-centric-engineering/sunrise/issues/660
[#662]: https://github.com/human-centric-engineering/sunrise/issues/662
[#661]: https://github.com/human-centric-engineering/sunrise/issues/661

## [0.10.0] — 2026-08-24

> **Alpha release.** Thirteenth tagged Sunrise release. **MINOR bump** — the
> fork-seam release. Five new `lib/app/*` seams (API-key scopes, account
> sections, evaluation graders, MCP resources, the footer attribution line),
> `components/app/**` and `components/framework/**` reserved and enforced, a
> fork tier able to declare its own Art. 15 subject-data sources, and one
> shared init gate behind the lazy seams so a fork's failing `initApp*()` can
> no longer leave half its registrations live.
>
> **No migration.** Zero migrations and no `prisma/schema/` change since 0.9.0,
> so a fork takes this with a plain `git merge v0.10.0` and no database step.
>
> **Security — read this section even if you skip the rest.** The
> outbound-redirect class that #628 opened is now closed. Five more sites
> validated their target exactly once and then followed `Location` unchecked —
> among them the webhook **test** route, which carried its HMAC to the final
> hop and reported that hop's status as the endpoint's, and the knowledge
> embedder, which would have posted uploaded document text to an unvalidated
> host. `executeHttpRequest` no longer follows redirects either, and every
> server-side `fetch()` must now declare a `redirect` policy, enforced by a
> guard that enumerates the call sites mechanically — the hand-written roster
> it replaced was wrong by three, which is the failure mode such a roster
> exists to prevent. Separately, **minting *or revoking* an API key now
> requires a browser session**: both verbs accepted a key of any scope, so a
> narrowly-scoped key could mint a `chat` key and reach every authenticated
> route as its owner, or enumerate and revoke its owner's keys including
> `admin`. And `GET /api/health` no longer discloses the Sunrise platform
> version — unauthenticated, it named the exact upstream release, and therefore
> the exact set of published issues, for *every* Sunrise-derived deployment
> rather than one.
>
> **Breaking-in-`0.x` changes — read before you merge.** `sunrise` is **gone**
> from the `GET /api/health` response; read `system.sunriseVersion` from
> `GET /api/v1/admin/stats`, or import `SUNRISE_VERSION` server-side. **MCP
> sessions are stateless by default** — the old per-process session `Map` meant
> `initialize` minted an id on one instance and the next call 404'd on another,
> unrecoverable by retry; set `MCP_SESSION_MODE=stateful` if you need the SSE
> stream or the three continuity methods on a single long-running process.
> **Tests run on `node` by default**, with a DOM opt-in per file, so a fork's
> own component tests fail with `ReferenceError: document is not defined` on
> the first run after merging — `npm run fix:dom-tests` migrates them by
> running them rather than by pattern-matching. **A fork-owned schema file must
> now account for every model it declares**, each one named as a subject-data
> source or excluded with a reason. `ApiKeyScope` is an open type and
> `validateScopes` returns a plain `boolean`;
> `CreateExposedResource['resourceType']` is now `string`.
>
> **If you took any 0.10.0 pre-release commit, check your landing page.** For
> five days `main` shipped `app/(public)/page.tsx` as a byte-identical copy of
> `app/(public)/about/page.tsx`, so `/` served the About page. It is fixed
> here, and the cause is worth knowing because it is not page-specific: a flat
> backup directory keyed by **basename**, in a tree with 82 files called
> `page.tsx` and 228 called `route.ts`. The same mechanism made
> `/api/health` return the admin stats payload two days later. A structural
> guard now fails when any two route modules under `app/` are byte-identical.
>
> **Cost attribution.** Four fixes, all the same shape — spend that was
> recorded but not attributable. Workflow capability spend sat against no step,
> `llm_call` rows were untagged, a zero-token row could capture a step's model,
> and a capability row did not say which capability it was. Separately, the
> rolling chat summary was being **recomputed on every turn** past the history
> window — a fresh summarisation of the whole dropped region, on the agent's own
> provider — and its cost row discarded by a double foreign-key violation, so
> nothing on the Costs page moved. Repeated and invisible at the same time.
>
> **Testing and CI, for anyone who runs the suite.** `npm run test:changed` is
> the new `/pre-pr` default: it runs what the branch can affect and gates
> coverage per changed file at 80%, rather than on a repo average that clears
> while a new file sits at 0%. The full suite is unchanged and remains CI's
> backstop.

### Added

- **`npm run fix:dom-tests` — the migration aid for a fork merging the
  node-by-default test environment (#649).** That change carries directives for
  Sunrise's test files and none for a fork's own, so on the first run after
  merging, every fork-authored component test fails with
  `ReferenceError: document is not defined`. Measured across the five forks on
  this machine: 1233 fork-authored test files, ~350 needing a directive — too
  many to annotate by hand.
  It **decides by running, not by pattern**. Sunrise's own migration used a
  static classifier and it was wrong in both directions: it over-declared 69
  files (matching the English words "knowledge _document_", "context _window_")
  and missed one entirely, whose DOM need lived in the source under test behind
  a `typeof` guard. A directive is written only for a file that **failed**, and
  kept only if the re-run **shows that file passing** — presence in the passed
  list, never absence from the failed one, since a path missing from a report
  may simply not have run. Anything it cannot justify is reverted before it
  exits, and it refuses a run that collected nothing at all
  (`numTotalTestSuites: 0`, what a typo'd path produces): that previously
  printed "no failure was caused by a missing browser global" and exited 0
  having run nothing. It never edits a file that already
  declares an environment, and it reports, without touching, the two groups it
  is not entitled to fix: real failures (Node's `fetch`/`Response` are stricter
  than happy-dom's, so some are bugs the old environment hid) and files that
  already ask for a DOM and fail anyway. `--dry-run` previews.
  `.context/testing/environments.md` gains the fork merge recipe this belongs
  to, including the one category nothing automated finds — a test whose
  *subject* touches the DOM behind a `typeof` guard, which passes on node while
  silently taking the server branch.

- **`/admin/overview` shows which Sunrise a deployment is running.** A
  `SystemInfo` card (`components/admin/system-info.tsx`) renders the fork's app
  version beside the Sunrise platform release it is built on, plus Node version
  and environment — the answer to "did that upgrade actually ship?" and to
  "which Sunrise are you on?", which until now needed a terminal.
  `GET /api/v1/admin/stats` gains `system.sunriseVersion` to feed it (see the
  Security entry). The card is a
  **server component** taking the stats payload as a prop, so the overview page's
  existing fetch feeds it — no client bundle, no second request, no hydration —
  and forks inherit it without editing a Sunrise-owned route.
  The whole `system` block of the stats payload was previously API-only, so
  `appVersion` had no UI consumer at all. Two details worth knowing if you adapt
  the card: the platform row is labelled **"Sunrise platform"**, not "Sunrise",
  because upstream `BRAND.name` *is* `"Sunrise"` and `APP_VERSION` equals
  `SUNRISE_VERSION` — a bare label renders the same word over the same number
  twice, and only a rebranded fork would ever notice; and a `null` stats payload
  renders an explicit "unavailable" message rather than an empty card, because
  `getStats()` returns `null` on any fetch failure and a broken stats API must
  not look like a healthy deployment on the page an operator opens *because*
  something is wrong. (#531)

- **`npm run test:changed` / `npm run test:changed:coverage` — a scoped local
  test gate, and the new default for `/pre-pr`.** The full suite is ~1080 files
  and roughly four minutes with coverage; two of them running at once across
  checkouts saturates a 10-core machine (measured: one run holds ~3.2 cores).
  The scoped pair runs the tests the branch can affect — vitest's own
  `--changed` selection against the merge base, uncommitted and untracked work
  included — and gates coverage on the **changed source files at 80% each**
  (`thresholds.perFile`) rather than on the repo average. Measured on a 10-core
  machine for a 20-file selection: ~5s wall idle, ~23s with another suite
  competing — about half of it the `vitest list` pre-pass that resolves the
  selection. `npm run test:coverage`'s own measured figure is 254s of in-vitest
  time. A project-wide average is the wrong question for a
  per-PR gate — it clears comfortably while a newly added file sits at 0%; a
  changed file with no test now reports **as 0%** rather than being absent from
  the report.
  The selection is unioned with `ALWAYS_RUN_TESTS` (`scripts/ci/scoped-tests.ts`),
  the tests whose subject is the repository rather than a module —
  `export-sources` (the Art. 15 manifest guard), `reserved-fork-tiers`, the
  fork-init seam roster, the outbound-redirect roster, the ESLint app boundary.
  Nothing imports `prisma/schema/*.prisma`, so no module graph reaches them and
  `--changed` would never select them; a scoped run without that union would
  silently stop enforcing exactly the rules this repo leans on hardest. The list
  is hand-written with a reason per entry because all three candidate detectors
  miss things, measured at 8167a36f — by fs-API name (22 found, misses 3), by `node:fs` import (16,
  misses 9), by repo-rooted read (14, misses `eslint-app-boundary.test.ts`,
  which reads the tree through ESLint and imports no filesystem module). A
  detector runs alongside as an **advisory** that prompts you to declare a new
  one; it is not a completeness guarantee and says so.
  Fails loudly rather than quietly: an unresolvable base ref, a failed
  `vitest list`, a signal-killed vitest, and a selected path that cannot be
  passed to vitest safely all exit 1, because a stale base produces a short file
  list and a short list is a quiet green. That last one covers two shapes a
  security review surfaced: a filename containing a newline, which `vitest list`
  prints across two lines so the second fragment can arrive as its own argv
  token (vitest reads options wherever they appear, so a fragment like
  `--config=x.test.ts` would replace the run's whole config, `setupFiles` and
  coverage `exclude` included); and a git C-quoted path, which stops ending in
  `.ts` and would otherwise fall out of the coverage list in silence. `origin/main` is
  fetched by default (`--no-fetch` opts out). The full-suite scripts are
  unchanged — a scoped run cannot prove the branch broke nothing elsewhere, and
  CI's `test-full` job (4-way sharded, every PR and every push to `main`)
  remains the backstop. Note for forks running `CI_TEST_SCOPE=changed`:
  `test-full` is skipped on PRs there and the `test-changed` job runs a bare
  `vitest --changed` with no always-run union, so the whole suite lands only
  after merge; the docs carry the one-line workflow change that closes it.
  Coverage includes are glob-escaped — `(protected)` and `[...all]` are
  picomatch syntax, so an unescaped route-group path matched no file, gated
  nothing and exited 0. See
  [`.context/testing/scoped-runs.md`](./.context/testing/scoped-runs.md).

- **A capability can declare that a persisted `scope` binds its arguments
  (#586).** `CapabilityContext.scope` has shipped since 0.5.0 as a carrier —
  threaded from an MCP key, a workflow execution or a nested `run_workflow`, and
  handed to `execute()`. It could not *do* anything: every scoped capability
  consumed it by hand, or a fork patched the dispatch path. Now a capability
  opts in at registration — `register(cap, { scopedBy: 'projectId' })` — and the
  dispatcher fills that argument when the caller omits it (step 4b) and refuses
  with `{ code: 'scope_conflict' }` when the caller names a different value. A
  key minted with `scope: { projectId: 'x' }` makes `projectId` ambient **and**
  makes it a boundary.

  **Two conditions, both defaulting to off.** The capability must declare the
  binding, and the caller's scope must be one the platform wrote
  (`scopeIsAuthoritative`). The four sites that build a dispatch context each
  spread `platformScope()` or `hintScope()` — the MCP key carrier and the two
  workflow executors take the first, `POST /api/v1/chat/stream` takes the
  second, because its `scope` comes from an untrusted request body. A mistake in
  either direction loses the binding rather than gaining one, and
  `run_workflow` drops a hint scope rather than passing it to
  `engine.execute()`, so the persisted `AiWorkflowExecution.scope` column never
  holds a consumer's hint. Note for fork adapter authors: the inbound-trigger
  route merges an adapter's `normalise()` scope under the operator's static
  one, so a bound value there can originate from a verified request payload
  rather than from config — more restrictive than no key at all, but worth
  knowing.

  **The binding is declared rather than inferred**, which is the whole design.
  An earlier cut read it out of the capability's published
  `functionDefinition.parameters` and armed whenever a scope map was present;
  that is admin-editable JSON which need not agree with the Zod schema the
  author wrote, and "a scope map exists" is a different question from "this tool
  is scoped". Declaring it also makes the gaps visible: measured against the
  fork that asked for this, inference covered 19 of its 29 capabilities and none
  of its nine `featureId`-keyed writes, with nothing to say which were which.

  **The invariant is re-asserted after validation** (step 7a), on the args
  `execute` actually receives, because `handler.validate()` is a Zod *pipeline*
  and may transform — three built-ins wrap their schema in
  `z.preprocess(unwrapApprovalPayload, …)`, which merges an `approvalPayload`
  object over the top level. Each pinned key must be **present and equal**;
  a stripped key or unreadable args (a `Map`, a class instance, anything behind
  an accessor — all of which answer `hasOwnProperty` with `false`) are refused
  with the second new code, `scope_unenforceable`. **The limit, stated because
  it cannot be fixed:** only top-level own properties are inspected, so a
  capability resolving its scope from a child id must not declare `scopedBy` for
  it — that check belongs in `execute()` or a `guard`.


- **`npm run check:missing-tests` — `/pre-pr` step 4f stops being prose.** Twelve
  of step 4's thirteen anti-pattern checks were prose, so every agent hand-rolled
  a scanner on every run — and a hand-rolled scanner's failure mode is *silence*,
  which is indistinguishable from a pass. The instance that prompted this used
  `compgen` (a bash builtin) in a zsh agent shell: the loop printed nothing and
  was nearly banked as a clean tree. 4f is now a tested script, and it answers in
  **three** verdicts rather than two: `covered`, `missing`, and — the one a
  mirror-path check gets wrong — `referenced only`, for a module no mirrored test
  covers but some test names. Measured over every tracked `.ts`/`.tsx` — 2301 files, 1146 of
  them non-exempt — **367 have no mirrored test, and 258 of those are covered
  some other way**: 240 named by a test file, 14 by the collapsed parent of a
  dynamic route, 4 by an aspect-named sibling. Only 109 are genuine gaps, so a
  two-answer check is wrong about 258 files in one direction or the other.
  Exemptions are decided by the TypeScript compiler where a filename cannot
  decide them — 14 `index.ts` files here carry their own code, and exempting
  every barrel by name hides 9 that have no test; 16 more declare no runtime
  value and are exempt for the opposite reason.
  It **reports and never gates on a finding**; exit `1` means only that it could
  not run, and it runs a sentinel through the classifier before every real scan,
  so a clean result is never printed by a scanner that cannot report a dirty one
  (#641).

- **`npm run check:changelog-drift` — a CHANGELOG bullet that a later commit
  made untrue.** `/pre-pr` step 5d asks whether a public-surface change is
  *missing* an entry and stops there; in a multi-round PR the likelier failure
  is a bullet that was accurate when written and was falsified by a later commit
  on the same branch. It fired six times on one PR (#625), and all six passed
  5d because `CHANGELOG.md` was in the diff. The new check correlates the
  identifiers a bullet quotes in backticks against the commits that changed
  those strings afterwards — **per line, not per bullet**, so a partial rewrite
  cannot make an older claim look fresh — and separately flags any commit SHA in
  `[Unreleased]` that is not reachable from `origin/main`, because a branch SHA
  stops resolving the moment the PR is squash-merged. It is wired into `/pre-pr`
  as step 5e and **never gates**: the correlation is a heuristic, and it cannot
  see a claim that was already wrong when written, or one that is stale by
  omission, or tell a commit that *changed* an identifier from one that merely
  mentioned it in a comment. Bullets an earlier PR left in `[Unreleased]` are
  reported behind their own heading, because every commit on the branch counts
  as later for those. All of it is stated where the check is run.

- **`lib/fork-init.ts` — one shared gate behind the lazy `lib/app/*` init seams.**
  `createAppInitGate({ label, subject, init, snapshot, restore })` owns the
  latch, the rollback, the log line and the log-safe error description — and
  `ensure()` never throws, structurally: its body is wrapped, so a `snapshot` or
  `restore` closure that fails cannot escape a public read on eleven registries,
  several of which are documented as always-safe-to-call. A seam that returns a
  **promise** is also called out at boot (`… must be synchronous, and the
  all-or-nothing rollback does NOT apply`), with its rejection routed to the log;
  `@typescript-eslint/no-misused-promises` already fails such a seam at lint, so
  this is the backstop for a fork that does not lint. Eleven of
  the thirteen `initApp*` seams run through it; the two that do not —
  `initAppNav`, called at module scope from a client component, and `initApp`,
  the boot hook that registers nothing itself — are pinned as exemptions with
  their reasons by `tests/unit/fork-init-seams.test.ts`. That test derives the
  seam list from `lib/app/`, fails when a new seam hand-rolls the gate, and diffs
  the roster in
  [`.context/architecture/fork-init-seams.md`](.context/architecture/fork-init-seams.md)
  against the code in both directions rather than leaving it maintained by hand —
  a prose roster is how #633 came to name four of the seven broken seams.

- **`overrideReasons` in `package.json` — an `overrides` change now has somewhere
  to answer.** `check:lockfile` gated on any change to the `overrides` block and
  ended with the word "Intentional?", which is a question a build cannot be told
  the answer to; wired into branch protection, its only routes past were
  bypassing the protection or weakening the rule. A per-key override transition
  now passes when that key's `overrideReasons` entry **moved in the same diff**.
  "Moved", not "exists": a reason landed in an earlier PR cannot wave a later
  change through, and a revert has to restate its case. Removing an override
  means removing its reason too. Reasons for keys a diff did not touch are never
  read, so a fork inheriting the whole upstream block is unaffected — the
  fork-sync breakage that sank the previous attempt (#584) cannot recur here.
  Forks with their own overrides should add a reason for each; nothing fails
  until one of them is next added or re-pointed. Removing an override that never
  had a reason is deliberately allowed — there is nothing to move, and failing
  it would fail forks for state they inherited from before the block existed.

- **`lib/privacy/subject-source-registry.ts` + `initAppSubjectSources()` — a
  fork tier declares its own subject-access sources.** The Art. 15 coverage
  guard scanned every `prisma/schema/*.prisma`, including the fork-reserved
  `app.prisma` and `framework-*.prisma`, but checked them against a manifest
  only core can write to — so a fork that filled `collectAppSubjectData()`
  exactly as documented still had a red core test and no fork-owned way to green
  it. `registerAppSubjectSources({ tier, sources, excluded })` is that way. A
  registry rather than one exported constant because `CLAUDE.md` reserves two
  fork tiers, and a single slot means a framework tier consumes the seam its
  leaf forks are entitled to. Skipping the reserved namespaces would have been
  smaller and was rejected: it trades a noisy false positive for a silent false
  negative, and an access request cannot survive silence. Vanilla Sunrise
  declares nothing and is unchanged.

- **`DeclaredAppSourceMissingError` (`lib/privacy/export-user.ts`).** Thrown when
  a tier declared a source whose `section` `collectAppSubjectData()` did not
  return — including one set to `undefined`, which `JSON.stringify` drops from
  the delivered bundle. Return the key with an empty array when the subject owns
  nothing; a bundle short by a section reads exactly like a complete answer,
  which is what this module's "a partial export is worse than no export" rule
  already said. Cannot fire in vanilla Sunrise, where nothing is declared.

- **`meta.app` — a fork tier's declared sources are summarised for the subject.**
  Each declared source contributes `{ model, section, disposition, description,
  rows }`, so a section under `app` is named and counted in the bundle's own
  manifest the way core's are. Its own list rather than folded into
  `meta.exported`, because an `exported` entry's `section` is a key of
  `personalData` and these are keys of `app` — folding them would send a reader
  looking in the wrong object. Empty in vanilla Sunrise.

- **A fork tier's exclusions are disclosed to the data subject.**
  `bundle.meta.excluded` now carries the registry's `excluded` rows alongside
  core's, so a fork table withheld from an export is named with its reason on
  the same terms as `AiMessageEmbedding`. Without it a fork install's bundle
  stated the boundary for core's tables and stayed silent about the fork's, and
  a subject could not tell "we hold nothing about you" from "we decided not to
  give it to you". No bundle shape change — the row type is identical — so no
  `EXPORT_FORMAT_VERSION` bump.

- **`lib/app/api-key-scopes.ts` + `withAuth(handler, { scope })` — least
  privilege is available to forks.** `AiApiKey.scopes` is a `String[]`, but the
  two places deciding what may go in it were closed lists in platform files, so
  a fork could *check* a scope of its own and no user could ever *create* one to
  check. `APP_API_KEY_SCOPES` unions into both. The enforcement half ships with
  it, because a wider scope list on its own is just labels: `withAuth` accepted
  a key of any scope, so the key on someone's phone reached every authenticated
  route as them. `{ scope }` applies to API-key callers only — a browser session
  is the full user — and is opt-in per route, so no shipped endpoint changes.
  `GET /api/v1/user/api-keys` now also returns `availableScopes`. (#542)

- **`lib/auth/api-key-scopes.ts`** — the scope vocabulary
  (`CORE_API_KEY_SCOPES`, `validateScopes`, `hasScope`, `listValidApiKeyScopes`,
  `ApiKeyScope`), split out of `lib/auth/api-keys.ts` so `createApiKeySchema`
  can read it without dragging Prisma into the client bundle. `api-keys.ts`
  re-exports all of it, so existing imports are unchanged.

- **`lib/app/account-sections.ts` + `lib/account-sections/registry.ts` — extra
  sections on `/profile` and `/settings`.** The account surface is where a fork
  commonly adds an account connection, a billing panel or an integrations list,
  and it had no extension point — so the only way in was editing a
  Sunrise-owned page and conflicting on every sync. `registerAccountSection({
  id, surfaces?, order?, Component })` renders at the foot of either page (or
  both, the default); `Component` receives `{ userId }`. The account-surface
  analogue of `lib/admin-nav/registry.ts`. Empty registry renders no node at
  all, so vanilla Sunrise is unchanged, and a throwing init rolls back anything
  it had already registered rather than half-rendering the account surface. (#595)

- **`lib/app/evaluations.ts` — fork-owned evaluation graders.** The grader
  registry advertised pluggability that only held for core: `registerGrader` was
  exported, but the only caller was the package's own barrel, and the batch
  worker runs in the **route** realm — so a grader registered from `initApp()`
  filled a map the worker never read. It either never reached the metric picker
  or threw `No grader registered for slug` mid-drain, after the subject calls
  were already paid for. `initAppGraders()` now runs once, lazily, before the
  registry's first lookup, so every route-realm reader sees it. Replacing a
  built-in slug still works (that is how a mock is swapped in) but is now logged
  at warn. A throwing init **rolls back** the registrations it had already
  made — otherwise a grader that had shadowed `exact_match` would keep rescoring
  every run while the log said none were registered. (#541)

- **`lib/app/mcp-resources.ts` — fork-owned MCP resource handlers.** MCP *tools*
  had a fork seam (`lib/app/capabilities.ts`); *resources* did not, so a
  read path a host could preload had to ship as a tool call. Fill in
  `initAppMcpResources()` with
  `registerMcpResourceHandler({ resourceType, uriScheme, handler })` and an app
  type flows through `resources/list|read|subscribe`, templates, caching,
  `resources:read` scoping, `McpExposedResource` gating and audit exactly like a
  core one. `uriScheme` is required — a fork resource silently inheriting
  `sunrise://` would advertise the starter's identity to every MCP client that
  lists it — and a built-in `resourceType` cannot be shadowed. The scheme binds
  to the type: `sunrise://…` filed under a fork type is a 400, and so is the
  inverse (`isUriSchemeValidForResourceType`, `mcpResourceUriSchemeFor`). A
  throwing init rolls back its own partial registrations, so a half-configured
  resource is never left dispatchable. Rows still default to
  `isEnabled: false`. (#563)

- **`components/app/**` and `components/framework/**` are now reserved fork
  tiers.** Sunrise creates nothing under either, so a fork's own React
  components merge cleanly on upgrade. This closes a live collision: the
  reserved list previously named only `.context/app/`, `lib/app/**` and
  `prisma/schema/app.prisma`, while forks were already shipping
  `components/app/` — if Sunrise had ever added a file there it would have
  landed on top of fork code. Note the difference in kind from `lib/app/`,
  which ships *scaffolds* you fill in: `components/app/` ships **nothing**, and
  you invent the structure. It exists because `lib/app/**` must stay
  framework-agnostic (no runtime framework imports, no `react-dom`), so every
  seam there is data and a component cannot live there. Enforced by
  `tests/unit/reserved-fork-tiers.test.ts`. (#561)

- **`lib/app/footer.ts` — `footerCopyright`.** The footer attribution line is now
  fork-owned: `null` keeps the platform default (`© {year} {BRAND.legalName}`),
  a string replaces it verbatim, `false` renders nothing. Read by **both**
  `PublicFooter` and `ProtectedFooter` so they cannot drift. `false` is the
  white-label case — a public surface that is an end-user artefact rather than a
  marketing site, where naming the platform operator is a leak rather than a
  credit. The **Cookie Preferences** control is unaffected and remains
  non-overridable. (#561)

- **`BRAND.description`, backed by `NEXT_PUBLIC_APP_DESCRIPTION`.** The root
  `<meta name="description">` for any page that does not set its own. Defaults
  to the product name rather than a sentence — a wrong sentence is worse than a
  short one. (#519)

- **`ChatInterface` endpoint props: `streamEndpoint`, `transcribeEndpoint`,
  `deleteConversationEndpoint`.** All default to today's admin routes, so
  existing callers are unchanged. A non-admin surface — a consumer page, or an
  app-owned route pinning `contextType`/`contextId` server-side — can now reuse
  the component. Its docblock also names which features are admin-only
  (`showInlineTrace`, the cost/token strip, approval cards) so a fork can decide
  what to turn off rather than concluding it must rebuild. `CHAT_TRANSCRIBE` is
  now registered in `lib/api/endpoints.ts` rather than living as a string
  literal in the component. (#526)

### Fixed

- **The public landing page was serving the About page.**
  `app/(public)/page.tsx` had been replaced wholesale with a byte-identical copy
  of `app/(public)/about/page.tsx`, so `/` and `/about` rendered the same hero,
  the same body copy and the same `title: 'About'`. `Pricing` and `FAQ` were
  left exported from `components/marketing/index.ts` and rendered by nothing.
  It shipped to `main` and would have shipped in this release.
  The page is restored, and its metadata carries the change the clobbering
  commit intended but did not apply: `title: 'Home'`, with the layout's
  `%s - ${BRAND.name}` template supplying the brand once.

  **How it happened, because the mechanism recurs.** A flat backup directory
  keyed by **basename**. In an App Router tree `page.tsx` and `route.ts` are not
  distinctive names — this repo has 82 of the first and 228 of the second — so
  `cp <several paths> "$TMP"/` keeps exactly one of each, and the restore writes
  it back over every path it came from. The commit that did it was editing
  `page.tsx` and `about/page.tsx` together: the small intended edit to
  `about/page.tsx` landed (6 lines), and `page.tsx` received about's whole file
  (331 lines) instead of its own 3-line change.
  The same mechanism hit `app/api/health/route.ts` two days later, which took
  the **stats** route's content and became an admin-guarded endpoint returning
  user counts. Both were verified after restoring — by diffing against the
  backup, which is corrupted-compared-against-corrupted, an assertion that
  cannot fail in the one place whose job is to notice. `npm run validate` passes
  either way: a clobbered route is a real, valid module, just the wrong one.

  **The guard is structural, not content-shaped**
  (`tests/unit/app/route-module-distinctness.test.ts`, registered in
  `ALWAYS_RUN_TESTS`): no two route-segment modules under `app/` may be
  byte-identical — `page`, `layout`, `route`, `error`, `loading`, `not-found`,
  `template`, `default` and `global-error`, 325 of them today. It catches both
  incidents above and needs no opinion about what any page *says*, which matters
  because the marketing pages are fork-owned placeholders: a core test pinning
  their content would be a core test a fork cannot satisfy, the #480 / #525 /
  #530 / #533 class this release closes four instances of. That is also why
  Sunrise still ships **no** content test for the landing page, and says so in
  the file. A fork with a genuine collision appends to the exported
  `ALLOWED_IDENTICAL_GROUPS` rather than editing the guard, so the merge stays
  additive the way `ALWAYS_RUN_TESTS` already is; it ships empty upstream, and a
  third file joining a declared group still fails. Its reach is byte-identity
  and no further — a copy that renames the default export passes.
  **Forks:** if you merged the affected range and had not yet rewritten your
  landing page, take this file wholesale; if you had, keep yours.

- **The rolling conversation summary was recomputed on every single turn past
  the history window, and the cost row for each of those calls was silently
  discarded (#654).** Two defects that concealed each other. The reuse check was
  `conversation.summaryUpToMessageId === lastDroppedId`, where `lastDroppedId`
  is `history[droppedCount - 1].id` — the **boundary of a sliding window**.
  `droppedCount` grows by about two a turn (one user message, one assistant), so
  turn 1 pinned the message at index 1 and turn 2 asked about index 3. The check
  could not hit in normal use: past roughly 25 exchanges (`MAX_HISTORY_MESSAGES`
  is 50 *messages* — `tool` rows count too), **every turn** paid for a fresh
  summarisation of the whole dropped region, on the agent's own provider.
  Meanwhile `summarizer.ts` logged that spend with `agentId: 'system'` and
  `conversationId: 'summary'` — literal strings into two columns that are real
  foreign keys — so each insert violated both, `logCost` caught the P2003 and
  returned `null`, and the call was `void`-ed. Nothing on the Costs page moved;
  the only signal was one error line per summary and the provider invoice.
  The fix changes the model rather than the comparison. The summary covers a
  **prefix** of the conversation, `summaryUpToMessageId` names the newest message
  in it, and reuse asks whether that prefix already contains everything this turn
  has to drop. Because the boundary moves every turn, staying reusable means
  summarising **past** the requirement: `SUMMARY_LOOKAHEAD_MESSAGES` (10) buys
  roughly five turns per call at the default cap. (Not at every cap: at
  `maxHistoryMessages` of 1–3 the clamp below leaves a lookahead of 0 or 1, so
  those agents still summarise every turn. Inherent — a two-message window
  cannot both summarise ahead and keep the last exchange — and each call is now
  a ~2-message fold rather than a full re-derivation.) The handler now passes `historyDropCount` to
  `buildMessages` so the summary boundary **is** the drop boundary — two
  independently-computed boundaries that had to agree is the shape that produced
  the bug, and nothing appears in the prompt both summarised and verbatim.
  Verbatim history consequently sits between
  `cap - min(10, floor(cap / 2))` and `cap` messages: **the lookahead never
  takes more than half the window.** That clamp is load-bearing, not defensive —
  `maxHistoryMessages` is validated `min(0).max(500)`, so a cap below the
  lookahead is supported, and an unclamped 10 summarised an agent with
  `maxHistoryMessages: 4` down to *zero* verbatim history — losing the assistant
  turn the user was replying to — on roughly every third turn. At the default
  cap of 50 it is `min(10, 25)` = 10, so the reuse win is untouched.
  `summarizeMessages` gained `previousSummary` and **extends** rather than
  re-derives, so a call costs what was *added* since the last one, not the length
  of the conversation. That also fixes a quieter loss: `loadHistory` returns at
  most 200 rows, so anything older used to leave the prompt and the summary
  together — the folded text now outlives the rows. (With one limit, pre-existing
  and not changed here: an agent whose `maxHistoryMessages` is at or above that
  200-row window never summarises at all, because nothing is ever dropped for
  the cap. Those conversations lose everything past 200 rows silently, as they
  did before. Filed as #655.)
  Three failure-path defects found by review and fixed with it: an empty
  completion (a content filter, or a reasoning model spending its token budget
  before emitting text) discarded the stored summary instead of falling back to
  it; rows whose `summary` column holds the placeholder — which the pre-fix code
  persisted unconditionally, so they exist in the wild — were treated as real
  and would have been folded forward indefinitely; and a stored summary whose
  pin has scrolled past the 200-row load window is now rendered without an
  invented count rather than dropped from the prompt entirely.
  A `fellBack` result is never
  persisted, which stops one transient provider error replacing a good summary
  with `[Summary unavailable]` and recording it as covering messages nothing
  describes.
  Embedding cost rows were the third part: recorded, counted in global totals,
  attributable to nothing. `embedText`/`embedBatch` take an optional
  `EmbeddingAttribution`, filled in by the `search_knowledge_base` capability
  (with the `isWorkflowAgentId` guard, since a workflow's `context.agentId` is a
  synthetic label and not an `AiAgent.id`) and by the `rag_retrieve` executor
  (`workflowExecutionId` + the carrier's `stepId`, which both execution cost
  readers filter on). Ingestion paths stay unattributed by design — no agent or
  conversation exists behind a document upload — and carry `metadata.kind`
  instead. All parameters are optional; forks calling these directly are
  unaffected.
  This was the **third** time a non-row-id reached one of those foreign keys
  after #599 and #600, so it also ships a guard:
  `tests/unit/lib/orchestration/llm/cost-log-fk-attribution.test.ts` derives
  every `logCost` call site in the tree and compares what each writes into
  `agentId` / `conversationId` / `workflowExecutionId` against a written
  allowlist, registered in `ALWAYS_RUN_TESTS`. A literal check alone would have
  caught this one and **neither** of the other two, which passed ordinary
  expressions that hold a workflow label on some paths — so the guard is a
  roster compared by set equality, and a new call site fails it until someone
  states why its value is a row id. Its limit is documented and was measured:
  it reads `logCost` call sites, so a value reaching a foreign key one hop away
  through a forwarding function is invisible to it — deleting the workflow guard
  in `search-knowledge.ts` leaves it green. Each forwarding hop has its own
  behavioural test instead.

- **Workflow capability spend now shows up against the step that caused it, and
  `agent_call` tool spend shows up at all.** #599 stopped these `AiCostLog` rows
  being lost to an FK violation; they existed after it and were still invisible
  in both places an operator looks. `CapabilityContext` gains a third optional
  carrier, `costLogMetadata`, merged **under** the dispatcher's own keys
  (`{ ...context.costLogMetadata, slug, success }`) so a caller cannot overwrite
  `slug` — which the per-capability stats route groups on — or hide a failure by
  setting `success`. The executors apply the same rule one level up
  (`{ ...ctx.costLogMetadata, stepId: step.id }`), so a run cannot misattribute
  its own rows to a different step.
  Two things ride on it. **`stepId`**: both execution readers do
  `const stepId = extractStepId(row.metadata); if (!stepId) continue;`, so every
  capability row was dropped from the execution detail and live cost panels, and
  `loadPastRuns` could not attribute it either. **Evaluation tags**: a run stamps
  `{ evaluationRunId, role }` on `ExecuteOptions.costLogMetadata`, and those
  stopped at the capability boundary.
  `agent_call` also gains `workflowExecutionId`, which it never passed. The
  asymmetry was inside one file — that executor's own LLM `logCost` set it while
  the capability dispatch beside it did not — so a tool an agent invoked
  mid-workflow recorded an `agentId` and a null execution link and never
  appeared against the run. (#600)

- **`llm_call` cost rows were untagged too, and `send_message_to_channel` was
  still losing rows outright.** Both found by enumerating every `logCost` call
  site rather than by reading #600, which named neither — it asserted
  `llm-runner.ts` already forwarded the carrier, and it does not.
  `runLlmCall` wrote `metadata: { stepId }` and nothing else, so an evaluation
  run's tags were missing from every LLM step, not just from tool calls.
  `send_message_to_channel` writes its own `OUTBOUND_MESSAGE` cost row and did
  so with `agentId: context.agentId` unconditionally — which from a workflow
  `tool_call` step is the synthetic `workflow:<id>` label, not an `AiAgent.id`.
  That is the identical P2003 data loss #599 fixed at the dispatcher, still live
  in a built-in because the dispatcher's guard does not cover a capability's own
  `logCost` call: **every outbound message sent from a workflow recorded no cost
  row at all.** Both now apply the guard and the merge.
  Three more boundaries turned up the same way, each found by checking a site
  rather than reading the issue. `chat/streaming-handler.ts` threaded
  `request.costLogMetadata` into its own four `logCost` calls but not into the
  dispatch context, so an agent evaluation — which runs its subject through that
  handler — tagged the subject's LLM spend and left every tool it called
  untagged. `engine/executors/judge-call.ts` **deliberately** withheld it, under
  a comment asserting the executors already tag those rows; they do not, because
  `driveJudgeAgent` logs through the chat handler rather than an executor, so
  evaluating a workflow with a `judge_call` step tagged every step except the
  judge. And `run-workflow` did not pass it to the child execution, so a nested
  workflow's rows were untagged.
  `.context/orchestration/capabilities.md` now carries the full roster of
  boundaries and what each owes — including the one that correctly forwards
  nothing, and the orchestrator-delegation case that remains unattributed. The
  rule is stated as a question to ask at a new boundary, not as a count, because
  the count has been wrong every time anyone has written one down. (#600)

- **A zero-token cost row can no longer capture a workflow step's model
  fingerprint.** `loadPastRuns` picks each step's dominant model with
  `bestTokens = -1` and `>`, so when every candidate ties at zero the winner is
  whichever row was inserted first. Giving `agent_call` dispatches a `stepId`
  puts the dispatcher's `model: 'n/a'`, 0-in/0-out row under the same step id as
  that step's LLM rows — and if those turns also reported zero usage, an `'n/a'`
  winner made `runMatchesFingerprint` reject the **entire** past run, silently
  degrading the estimator to heuristic once enough runs fell below
  `EMPIRICAL_MIN_SAMPLES`. Zero-token rows are now skipped, which is safer
  rather than merely narrower: a step left with no fingerprint entry is treated
  as no signal and skipped, not as a mismatch. (#600)

- **A capability cost row now says which capability it was.** The execution
  detail and live panels project `metadata.slug` into their `CostEntry`, and the
  per-call cost table renders it in place of the model column. Capability rows
  are all `capability/n/a` with 0 tokens and $0, so making them visible without
  this turned an `agent_call` step that invoked five tools into five identical,
  information-free rows — a cost table saying nothing about cost. LLM rows are
  unchanged and still identify themselves by `provider/model`.
  Three cases are documented as **known exceptions** rather than fixed, in
  `.context/orchestration/capabilities.md`: the judge path's row carries no
  execution link because the chat handler sets none; orchestrator delegations
  stamp a synthetic step id no panel can match; and
  `send_message_to_channel` renders `$0.0000` because its model string is not in
  the registry and `logCost` takes no cost override. Each needs a wider change
  than this one. (#600)


- **A fork init that threw kept the registrations it had already made, while
  logging that the feature was disabled.** Six seams — `jobs`,
  `context-contributors`, `guard-floor-contributors`,
  `guard-event-contributors`, `knowledge-access-contributors` and
  `user-created` — caught the throw, said "disabled", and left everything
  registered before it live. A job kept running on every maintenance tick (and
  held the idle gate open at its interval) from a config its author believed had
  not loaded; a knowledge-access contributor kept widening a restricted agent's
  document set, which is the only direction those can move; a user-created hook
  kept provisioning, emailing or billing every new account. All six now roll
  back to the pre-init registry, so the message is literally true. A second
  latent bug went with it: `String(err)` throws on a null-prototype value, and
  only one of the eleven seams guarded it. In the nine others that had a catch,
  the log call itself could throw and escape it — after the rollback, in the
  three that had one — surfacing as an unexplained failure of the very thing the
  catch protects (#633).

- **One misdeclared app capability stopped the fork's others from registering.**
  `capabilityDispatcher.register()` throws on an authoring mistake
  (`processesPii = true` with no `redactProvenance()` override) and it threw
  mid-flush, so a fork with 28 registrations and a bad one at position 12 got 11
  in the dispatcher, 16 never reached, and every dispatch path throwing. The
  flush now isolates per entry: the failing capability is named in the log and
  skipped, the rest register. One case is not a clean skip and says so — when the
  failed registration was replacing an existing slug via `register(cap, { slug })`,
  the handler it was replacing stays live *without the fork's guard*, so it logs
  that rather than "skipping it". **A throwing `initAppCapabilities()` itself still
  re-raises** rather than degrading like the other seams — rollback costs the
  fork its whole toolset, and an agent missing every tool answers from its own
  weights with nothing marking the gap — but it is now latched before it runs,
  so it no longer re-runs on every chat turn and every workflow step for the
  life of the process (#633).

- **Core tests a fork could not satisfy (#480, #525, #530, #533).** Filling a
  seam correctly turned the suite red in four places: the subject-access
  coverage guard (above), the capability registry's idempotency count (which
  reported "expected 13, got 27" under a test named *is idempotent*, sending the
  reader after a double-registration bug in wiring that was already correct),
  twelve test cases across eight files that wrote `/dashboard` and `Dashboard`
  instead of importing `AUTH_LANDING_ROUTE` / `AUTH_LANDING_LABEL` — measured by
  filling the seam and running the **whole** suite, which is now down to the one
  intended `SEAM_DEFAULTS` pin — and
  `smoke:export`. `tests/unit/fork-seam-coupling.test.ts` now requires any core
  artifact reading a `lib/app/*` seam unmocked to carry a `FORK NOTE`.

- **Four proxy assertions compared a redirect with `toContain('/dashboard')`,**
  which matches a query string or a longer path — and for a fork landing on `/`
  matches every URL there is. They compare the parsed pathname exactly now,
  which is stronger for vanilla Sunrise too.

- **A parameterised MCP resource URI now matches when its `{param}` is not the
  last path segment.** `hub://projects/{id}/plan` collapsed to
  `hub://projects//plan` under the strip-then-`startsWith` test, which no
  concrete URI starts with, so the read returned `null`. Every core template
  happens to be trailing, which is why nothing noticed. The prefix test is kept
  alongside the new exact-fill test, so every URI that resolved before still
  resolves.

- **Timers are cancelled on unmount across 19 components.** Every unmanaged
  `setTimeout` in `components/**` — one not stored in a ref that a cleanup
  clears — outlived the component
  that scheduled it. The dominant case — "hide the success banner after N
  seconds" — is a state update React discards, so it looked harmless; two were
  not. `chat-interface`'s follow-up poll re-queued itself indefinitely after
  unmount, because `streamingRef.current` freezes at its last value and nothing
  else terminated the chain, and its reconnect backoff held a timer for up to
  four seconds past teardown. A new `useTimeout()` in `lib/hooks/` schedules
  work that is cleared on unmount. It matches `setTimeout` in one deliberate
  respect and diverges in another: scheduling twice still leaves two independent
  timers, but **after unmount `schedule()` is a silent no-op**. That is what
  makes an uncancellable timer impossible, and it is the behaviour to know about
  before reaching for the hook — an effect that genuinely must outlive its
  component wants a bare `setTimeout` and its own cleanup. **A fork that has
  overridden any of these components carries the same defect**; the affected
  files are listed in [#625](https://github.com/human-centric-engineering/sunrise/pull/625).

- **CI test jobs no longer inherit `CI_NODE_HEAP_MB` once per worker.**
  `NODE_OPTIONS: --max-old-space-size` is set at workflow level and is a
  **per-process** cap, but `test-full` and `test-changed` fork roughly
  `cores - 1` workers apiece — so the real ceiling was `workers × the knob`. At
  the 5120 default that is ~15.4GB on a 4-vCPU/16GB public runner; at 8192 — the
  value `ci.md`'s own worked example recommended until this release, four lines
  above a rule forbidding it — ~24.6GB on the same runner. That example is now
  6144, so **a fork still carrying 8192 should re-derive its floor by
  bisection** rather than assume the value was chosen for its codebase. **The documented remedy for one job was the trigger for
  another**, and the failure it produced was an OS OOM kill rather than a clean
  V8 abort — surfacing as `Failed to start forks worker`, or as a shard quietly
  missing from the file count. Both test jobs now opt out of it, taking Node's
  own memory-derived default. Every other job still inherits it — the
  single-process ones it was sized for (`typecheck`, `lint`, `build`) and the
  rest (`smoke`, `docker`, `lockfile`), none of which fork workers. A new `CI_TEST_NODE_HEAP_MB` gives
  the test jobs their own knob for the case Node's default is not enough; unset
  (the default) means no flag at all, and it must be sized per worker rather
  than per runner. **Forks that have
  raised `CI_NODE_HEAP_MB` should re-read
  [`.context/architecture/ci.md`](./.context/architecture/ci.md) — and lower it
  to fit before flipping a repo private**, where `ubuntu-latest` is 2 vCPU / 8GB.

### Removed

- **BREAKING: `sunrise` is gone from the `GET /api/health` response.** Also
  removed from `HealthCheckResponse` (`lib/monitoring/types.ts`) and
  `healthCheckResponseSchema` (`lib/validations/monitoring.ts`). Anything reading
  `body.sunrise` from that endpoint — an uptime monitor asserting on it, a
  deploy-verification script grepping it — breaks. Read
  `GET /api/v1/admin/stats` (`system.sunriseVersion`) instead, or import
  `SUNRISE_VERSION` server-side. `version` is unaffected. **Why** is under
  Security below; this entry exists so a fork scanning `Removed` for upgrade
  breakage finds it. (#531)

### Security

- **`GET /api/health` no longer discloses the Sunrise platform version.** The
  `sunrise` field is **removed** from the response — a breaking change to a
  documented public surface, and the reason is that the surface was public.
  The endpoint takes no authentication (verified: it is absent from `proxy.ts`'s
  `protectedRoutes`, and the handler carries no guard), so the field named the
  exact upstream release a deployment runs, and therefore the exact set of
  published issues to try against it, to anyone who asked. Unlike a fork's own
  app version, that answer is useful against **every** Sunrise-derived
  deployment rather than one.
  It is now served from `GET /api/v1/admin/stats` as `system.sunriseVersion`,
  behind `withAdminAuth`, and rendered on `/admin/overview` — see the Added
  entry above. `version` (the fork's `package.json` version) **stays** on the
  health payload: it is the fork's own number to disclose, it means nothing
  outside that fork, and container health checks and deploy-verification scripts
  read it.
  `HealthCheckResponse` (`lib/monitoring/types.ts`) and
  `healthCheckResponseSchema` (`lib/validations/monitoring.ts`) drop the field
  with it. The schema **tolerates** a payload that still carries one — Zod's
  default object behaviour strips unknown keys — so a fork that keeps `sunrise`
  on its own health route, and a rolling upgrade serving both shapes at once,
  both keep working against `useHealthCheck`. **What breaks:** anything reading
  `body.sunrise` from `/api/health` — an uptime monitor asserting on it, a
  deploy script grepping it. Read `/api/v1/admin/stats` instead, or import
  `SUNRISE_VERSION` server-side.
  `tests/integration/api/health.test.ts` now asserts the **exact** top-level key
  set rather than a list of `toHaveProperty` calls. The old form could only
  catch a field going missing, never one appearing, which is how this one sat
  there unquestioned; every future field is now a decision someone has to take
  deliberately.
  A whole-tree guard (`tests/unit/sunrise-version-disclosure.test.ts`, added to
  `ALWAYS_RUN_TESTS`) holds the invariant that actually matters: **no
  unauthenticated route's import graph reaches `SUNRISE_VERSION`**. Three routes
  still return it — admin stats, the MCP settings route, and the
  `POST /api/v1/mcp` `initialize` handshake — and all three are authenticated.
  The guard computes that roster by walking the tree rather than listing it,
  because the hand-written version of that roster was wrong while this very
  change was being written: it named one route and missed two, one of them
  reached through two hops of imports. (#531)

- **Five more outbound sites refuse redirects, closing the class #628 opened.**
  Each validated its target exactly once and then followed `Location` headers
  unchecked. `webhooks/[id]/test` was a one-line divergence from
  `webhooks/dispatcher.ts` on the *same* `webhook.url`, and because
  `X-Webhook-Signature` is a custom header name the fetch spec does not strip
  cross-origin, the HMAC travelled — while the admin UI reported the final hop's
  status as the endpoint's, so a moved endpoint read as healthy.
  `knowledge/embedder.ts` would have posted uploaded document text to an
  unvalidated host. `llm/provider.ts`'s `fetchWithTimeout` is set as
  defence-in-depth: both its production callers pass hardcoded hosts today, but
  it is an exported generic wrapper and so the seam a fork reuses with a
  configured host.
  **And both vendor SDK clients, which no sweep had found** — `llm/openai-compatible.ts`
  hands the admin-set `AiProvider.baseUrl` to `new OpenAI({ baseURL })`, and
  `llm/anthropic.ts` passes no `baseURL` at all yet the SDK defaults it to
  `ANTHROPIC_BASE_URL`, so pointing it at a gateway is one env var away. Neither
  SDK sets a redirect policy, so undici followed every hop carrying the prompt —
  and Anthropic authenticates with `x-api-key`, a custom header name the spec
  does **not** strip cross-origin, so its key travelled too. Both are fixed with
  a `fetch` wrapper rather than by trusting SDK defaults, which also returns
  them to the view of
  `tests/unit/lib/security/outbound-fetch-redirects.test.ts` — that scan sees
  literal `fetch(` calls only, which is how they survived three sweeps. The
  wiring is pinned by a per-client unit test, since deleting the wrapper would
  remove the literal call from the scan along with it.
  **A provider or webhook endpoint that answers 3xx now fails instead of being
  followed; re-point it in config.** The guard's `KNOWN GAP` rows are gone, and
  its docblock now states what it cannot see (#635).

- **The embedding path re-checks its provider URL at the point of use.**
  `callEmbeddingApi` read `AiProviderConfig.baseUrl` straight from Prisma and
  called it. The only other guard is the Zod refine at create/update, which
  seeds, imports and direct DB writes bypass — which is precisely why
  `provider-manager.ts` already re-checks at its own point of use. So a
  seeded or imported row pointing at, say, the cloud metadata endpoint would
  have had uploaded document text POSTed to it on the **first** hop, which no
  redirect policy can help with. Now runs `checkSafeProviderUrl` with
  `allowLoopback` driven by the provider's `isLocal`, and throws before any
  request leaves (#635).

- **`executeHttpRequest` no longer follows redirects.** The orchestration HTTP
  executor validated its host allowlist once, against the initial URL, then
  called `fetch()` with no `redirect` option — so undici's default `'follow'`
  applied and every subsequent `Location` was unvalidated. #534 fixed four
  sibling sites and missed this one, because that sweep was scoped by grepping
  `checkSafeProviderUrl` and this site guards with an env host allowlist
  (`isHostAllowed`) instead. It is the sole path for
  the `call_external_api` capability, the workflow `external_call` step, and the
  Twilio / WhatsApp Cloud adapters — and the capability returns the response
  body to the model, making it a read primitive rather than a blind write.
  Auth travelled too: `bearer` and `basic` are stripped cross-origin by the fetch
  spec, but `api-key` with a custom header name is not, and `query-param` puts
  the secret in the URL. Now `redirect: 'error'`, matching the three siblings.
  **Exploitation always needed an operator to have set
  `ORCHESTRATION_ALLOWED_HOSTS` (unset by default, fail-closed) AND an
  allowlisted host to emit a redirect**, so this is hardening rather than an
  open door — but the rule is stated in `lib/security/safe-url.ts` and four of
  five sites already followed it. A newly-redirecting endpoint now fails
  non-retriably with `fetch failed: unexpected redirect` rather than being
  chased; re-point the URL in config.

- **Every server-side `fetch()` now declares a redirect policy, enforced by a
  test.** `tests/unit/lib/security/outbound-fetch-redirects.test.ts` enumerates
  the call sites mechanically and fails CI on one with no `redirect` option,
  carrying legitimate exemptions and known gaps as pinned rows. It replaces a
  hand-written roster which review found wrong by three — a list maintained by
  memory has the exact failure mode it was written to prevent. Writing the check
  turned up three further sites of the same class as this fix, now tracked as
  **#635**: `llm/provider.ts` and `knowledge/embedder.ts` (admin-set provider
  `baseUrl`, validated once) and the webhook **test** route, which follows
  redirects on the same URL its production dispatcher refuses them on, carrying
  an HMAC in a custom header the fetch spec does not strip.

- **Minting *or revoking* an API key now requires a browser session.** `POST`
  and `DELETE` on `/api/v1/user/api-keys` used `withAuth`, which accepts a key
  of any scope. Minting was privilege laundering — a key scoped to one narrow
  job could mint a `chat` key and reach every authenticated route as its owner,
  so least privilege that can self-escalate is not least privilege. Revoking is
  destructive rather than escalating, but `GET` returns every key's id, so a
  leaked `chat`-scoped key could enumerate its owner's keys and revoke all of
  them, `admin` included. Both now 403 for a key-authenticated caller,
  mirroring the existing refusals on `PATCH /api/v1/users/me` (email) and
  `GET /api/v1/users/me/export`. Browser sessions are unchanged, and no
  headless flow loses anything it still had — a rotate-and-revoke script needs
  `POST` too.

### Changed

- **Tests run on `node` by default; a DOM is opt-in per file.** Vitest builds a
  fresh environment per test file, and constructing a happy-dom Window means
  building the whole browser API surface — which two thirds of this suite never
  touches. A file that needs one declares it on its first line
  (an environment docblock on line 1); 405 files carry one, 682 run on node.
  Measured back-to-back on `tests/unit/lib` (434 files) under identical load:
  **49.3s wall / 141s CPU** against **58.1s / 191s** with happy-dom everywhere,
  and in-worker environment construction of **11.4s against 79.5s**. Read the
  CPU and environment figures rather than wall clock — wall moves with whatever
  else is running, aggregate work is what a shared machine is short of.
  **It is also a correctness fix.** happy-dom defines `window`, so `lib/env.ts`
  validated only the _client_ schema and every server variable read as
  `undefined` — anything branching on `TENANCY_MODE`, `CAPABILITY_BINDING_MODE`
  or `MCP_SESSION_MODE` was silently exercising the undefined path. 44 of the 47
  test files importing `@/lib/env` now see the real server schema (the three
  exceptions are two component tests and `env.test.ts`, which asserts on
  `typeof window` deliberately). The switch
  surfaced one such masked case: `successResponse(…, { status: 204 })` throws on
  Node's `Response` (204 forbids a body) and only ever "passed" because
  happy-dom's is lenient; nothing calls it that way, and the test now pins the
  real constraint.
  Getting it wrong is asymmetric: a DOM test on node fails loudly
  (`ReferenceError: document is not defined`), but a node test that picks up
  happy-dom **passes** and quietly rejoins the class of test this change exists
  to escape. `tests/unit/vitest-environment-directives.test.ts` guards the
  mechanical half (directive on line 1, no conflicting values, known environment
  name) and is registered in `ALWAYS_RUN_TESTS`; it cannot tell you a file did
  not need the DOM it asked for, and the docs say so. Vitest matches the
  directive **anywhere in a file**, so a comment merely discussing it applies
  it — that bit twice while writing this, once silently.
  The node default also needed a second network guard: `tests/setup.ts` refused
  real requests through happy-dom's fetch interceptor, which covered none of the
  node files. Both halves now exist and both now have tests; neither did before. Chosen as a docblock rather than
  `test.projects` because a projects config prefixes `vitest list` output with
  `[name] `, which would break `npm run test:changed`; `environmentMatchGlobs`
  no longer exists in vitest 4. **Forks:** the directive is per file, so it
  merges cleanly; a new component test that dies on `document is not defined`
  just needs the line. See
  [`.context/testing/environments.md`](./.context/testing/environments.md).

- **`MCP_SESSION_MODE` — MCP sessions are now stateless by default, so the
  handshake survives a function-per-request platform.** Sessions were held in a
  per-process `Map`: `initialize` minted an id on one instance, the client's next
  call was load-balanced to another, and that instance looked the id up in its
  own empty map and returned `404 Session not found or expired`. Observed on a
  production Vercel deploy — one session id, one instant, three instances, two
  404s and a 200. **No client retry recovers it**, because the session is not
  lost, it is invisible to live siblings, so re-initialising just repeats the
  race. The default issues no `Mcp-Session-Id`, which per the Streamable HTTP
  transport means the client never sends one, so there is nothing that can fail
  to be found.
  **What this costs you if you are on a single long-running process:** the SSE
  stream (`GET` answers `405 Allow: POST`), `resources/subscribe`,
  `resources/unsubscribe` and `logging/setLevel`, which refuse with a new
  `STATELESS_UNSUPPORTED` (`-32005`) rather than accepting work they would drop —
  and `initialize` no longer advertises them, so a conforming client does not
  ask. **Set `MCP_SESSION_MODE=stateful` to keep them.** That mode is a
  legacy-compatibility mode rather than a richer one: MCP revision `2026-07-28`
  removes protocol-level sessions and the `initialize` handshake outright and
  prescribes exactly what `stateless` does. **`stateful` is not needed to serve
  older clients** — that is backwards: `stateless` dispatches `initialize`
  normally and **connects** for every client `stateful` does, plus `2026-07-28`
  clients that `stateful` refuses with `400 Missing Mcp-Session-Id header`. Choose it
  for the SSE stream or the three continuity methods, on one process — plus one
  smaller difference: it remembers the negotiated protocol version, so a client
  that omits `MCP-Protocol-Version` on later requests keeps its `2025-06-18`
  tool annotations instead of falling back to `2024-11-05`.
  **Two operator-facing consequences of the default.** `Max sessions per key` in
  the admin MCP settings has no effect — nothing creates a session, so there is
  nothing to cap — and the admin Sessions page is always empty even while clients
  are connected. Both surfaces now say so rather than reading as a broken setting
  and an idle server. And note the startup guard fails the **whole app** build,
  not just MCP: it sits at module scope in a file the MCP barrel re-exports, and
  seven non-MCP admin routes reach that barrel transitively. Choosing `stateful` on a platform that announces itself (`VERCEL`,
  `AWS_LAMBDA_FUNCTION_NAME`) throws at startup with the fix in the message; that
  guard is a safety net, not a boundary — a multi-replica container deploy hits
  the same bug undetected (#609).

- **A fork-owned schema file must now account for every model it declares.**
  Any file in `prisma/schema/` that is not one of Sunrise's own eleven — not
  just `app.prisma` and `framework-*.prisma` — is treated as a fork tier's and
  held to full accounting: each model declared as a source, or excluded with a
  reason, rather than run through core's `userId`/`createdBy` heuristic. Core
  reads its own column vocabulary and cannot read yours, so a table keyed
  `authorId` or `respondentId` was invisible to that scan. No effect on vanilla
  Sunrise, where `app.prisma` ships empty.

- **`npm run smoke:export` asserts the app seam works rather than that it is
  untouched.** It checked `Object.keys(bundle.app).length === 0`, which
  implementing the seam makes false by construction — and the script is not in
  `validate` or `npm test`, so a fork got a green local run and a red pipeline.
  It now asserts every declared section arrived and is empty for a subject who
  owns nothing, which also catches a collector matching a stranger's rows.

- **`ApiKeyScope` is an open type and `validateScopes` returns `boolean`.**
  `ApiKeyScope` was a closed union and is now `CoreApiKeyScope | (string & {})`,
  which keeps autocomplete on the five core names while accepting a fork's.
  `validateScopes` consequently returns a plain `boolean` rather than the type
  predicate `scopes is ApiKeyScope[]` — against an open type that predicate
  narrowed nothing while reading as a guarantee it could not make. The runtime
  check is unchanged.

- **`CreateExposedResource['resourceType']` and
  `ListExposedResourcesQuery['resourceType']` are now `string`, and
  `createExposedResourceSchema.uri` no longer requires `sunrise://`.** Both
  schemas and both inferred types are exported, so a fork consuming them sees a
  weaker type. That is the type-level shadow of the validation change below —
  the *runtime* surface is equal-or-stricter, because membership moved to the
  route rather than being dropped.

- **MCP resource `uri` and `resourceType` are validated against what can
  dispatch, not against a closed enum.** `POST /api/v1/admin/orchestration/mcp/resources`
  now rejects a URI whose scheme nothing registered and a `resourceType` with no
  handler. This is strictly stricter than the Zod enum it replaces — that enum
  could not see a core type whose handler had gone missing — while letting a
  fork create `hub://projects/{id}/plan`. The Zod schema keeps a format check
  only; membership moved to the route because `lib/validations/mcp.ts` is
  imported by client components and the registry reaches `lib/app/`.

- **Metadata no longer hardcodes the starter identity.** `app/layout.tsx`
  shipped `"${BRAND.name} - Next.js Starter"` and a description advertising "a
  production-ready Next.js starter template"; `app/(public)/layout.tsx` shipped
  the same blurb again, and the landing and About pages hardcoded the literal
  `Sunrise` in their titles and social cards. All of it now comes from the
  `BRAND` seam, and the root title uses the object form so un-templated pages
  inherit `%s - ${BRAND.name}`. Route groups declaring their own
  `title.template` are unaffected.

  **Fixing the root layout alone is not enough, and that is worth knowing if you
  carry a patch here.** Next resolves metadata at the nearest segment that
  defines a field, so any route group declaring `description` overrides the root
  outright — all four of Sunrise's do. `tests/unit/app/layout-metadata.test.ts`
  is now on its **third** shape, because the first two both passed while the
  blurb was still live: v1 asserted on the root `metadata` object, which cannot
  see a route group's override, and v2 text-scanned
  `export const metadata[^;]*?;`, which any value hoisted into a module const
  escapes — exactly what the two remaining offenders did. Both guessed at
  *where* a leak might be written. v3 does not guess: it stubs
  `NEXT_PUBLIC_APP_NAME` to a value no fixture would produce, re-imports each
  metadata module, and reads the strings Next would actually serve. Anything
  still naming the product after that is hardcoded by definition — however it
  was spelled, hoisted, interpolated or computed.

  Page **body copy** remains fork-owned and deliberately out of scope — the seam
  covers the brand name, not marketing prose (see `lib/brand.ts`).

- **The public footer's copyright moved inline, and dropped ". All rights
  reserved."** It had a dedicated centred row costing ~44px; `ProtectedFooter`
  has always rendered the same content inline for free. Forks hosting no-login
  app surfaces in `(public)` — where vertical space is scarce — get that back
  with no configuration. The shorter wording matches `ProtectedFooter`; the
  phrase is legally inert under Berne, and because `legalName` falls back to the
  *product* name, the old default had personal and internal forks asserting all
  rights on behalf of a product rather than a company. Set `footerCopyright` to
  a string to restore any wording you want.

- **`npm run lint` runs under an explicit Node heap cap.** Node derives its
  default heap from machine RAM and stops there — 4288MB on a 16GB host,
  however much of the rest is free — and cold, whole-repo, type-aware
  `eslint .` needs ~4.1GB. Base Sunrise clears that by about 2%; **a fork with
  real code on top does not**, and it fails as `exit 134` (SIGABRT) with no
  message naming memory. Measured across the fork family: Sunrise 4.05 GiB and
  passing, two ~2,700-file forks aborting and needing 5120, a ~1.9x fork
  needing 6144. `lint` and `lint:fix` now go through `scripts/run-capped.mjs`,
  which appends `--max-old-space-size` to `NODE_OPTIONS` — **only when nothing
  has set one already**, so CI's `CI_NODE_HEAP_MB` stays authoritative and a
  fork's measured value is never silently replaced. `NODE_HEAP_MB` overrides
  the 6144 default locally; it is clamped to 75% of physical memory and floored
  at Node's own default, so on a machine too small for it the wrapper is a
  no-op rather than a downgrade. `type-check` and the pre-commit hook are
  deliberately **not** capped — measured at 1.64-1.75 GiB and 1.85 GiB
  respectively, both with a wide margin. See
  [`.context/architecture/lint-toolchain.md`](./.context/architecture/lint-toolchain.md#memory-why-lint-runs-under-an-explicit-heap-cap).

- **The test jobs no longer attach a Postgres service container.** `test-full`
  (×4 shards) and `test-changed` each started a `pgvector/pgvector:pg15`
  container and ran `db:migrate:deploy` + `db:seed` against a database **no test
  could reach**: `tests/setup.ts` is a global `setupFiles` entry and overwrites
  `DATABASE_URL`, so a query would have authenticated as a user the container
  never created. Measured at ~37s per shard against a 143s vitest step — ~2.5
  job-minutes on every push, plus a term in the test-job heap budget on the 8GB
  private runner where it is tightest. `smoke` keeps its container; it is the
  job that queries Postgres for real. Both test jobs keep `DATABASE_URL`, which
  `prisma generate` wants defined and never connects with. **A fork that has
  repointed `tests/setup.ts` at the CI database and added genuinely DB-backed
  tests will go red** — re-add the `services:` block and the two steps, both
  shown in
  [`.context/architecture/ci.md`](./.context/architecture/ci.md#the-postgres-service-container).

- **Tests in the happy-dom environment no longer touch the network.** happy-dom loads
  `<script src>` and `<link rel=stylesheet>` for real (both flags default to
  *off*), and resolves relative URLs against its default document origin,
  `http://localhost:3000` — so a full run made ~470 failed connections to a dev
  server that was not running. Both loaders are now disabled, and a
  `settings.fetch.interceptor` refuses any remaining request with the same
  error shape happy-dom itself throws for a failed connection — a `DOMException`
  named `NetworkError`, not a `TypeError`. **A fork whose tests rely on a
  real HTTP call will now fail fast** with a message naming the URL; stub it
  with `vi.stubGlobal('fetch', …)` or mock the module that issues it. Note this
  has to hook happy-dom's own fetch layer — it ships its own implementation
  over `node:http` and binds it before `tests/setup.ts` runs, so patching
  `globalThis.fetch` intercepts none of it. Two exemptions: an **aborted**
  request still rejects with `AbortError` (happy-dom runs the interceptor before
  its own signal check, so refusing unconditionally would silently break every
  `if (err.name === 'AbortError')` branch), and `data:`/`blob:` URIs pass
  through, since they open no socket.

- **Vitest worker count is capped off CI** — at
  `min(4, floor(cores / 2))`, so 4 on a 10-core machine, 3 on a 6-core, 2 on a
  4-core, 1 on a 2-core. Sized against vitest's **watch** default
  (`floor(cores / 2)`) rather than its `run` default (`cores - 1`), because every
  local script here is watch mode and `resolveMaxWorkers` returns an explicit
  `maxWorkers` before it reaches the watch branch — a flat 4 would therefore
  *raise* the count on any machine smaller than this one. The default assumes a
  machine running one suite; agents run this one in the background behind
  `validate` and `/pre-pr`, often several at once against different forks. Measured on a 10-core machine, the cap costs ~6% wall-clock
  (239s → 254s) while halving the aggregate work (summed in-worker test time
  860s → 326s) — the default was buying contention, not parallelism. CI is
  untouched: a shard has its runner to itself and runner size varies by fork.

## [0.9.0] — 2026-08-17

> **Alpha release.** Twelfth tagged Sunrise release. **MINOR bump** — the
> largest batch Sunrise has cut: a security sweep, a dependency-hygiene
> programme, and the production Docker path made to actually work.
>
> **No migration.** Zero migrations and no `prisma/schema/` change since 0.8.1,
> so a fork takes this with a plain `git merge v0.9.0` and no database step.
>
> **Security — read this section even if you skip the rest.** An SSRF sweep
> closed four related holes: `checkSafeProviderUrl()` validated only the first
> hop, so a redirect to `169.254.169.254` reached cloud metadata and had the
> body ingested as a knowledge document; `http://[::ffff:169.254.169.254]/`
> matched nothing in the denylist, so every range check returned false;
> escalation webhooks were never validated at all; and the webhook subscription
> dispatcher followed redirects. An open redirect in `isRootRelativePath()` was
> reachable from the login form's `callbackUrl` — the victim authenticates on
> the genuine page and lands on the attacker's origin. Storage HMAC schemes are
> now domain-separated, and the local storage provider refuses a key escaping
> its own root.
>
> **Node 24 is now the floor.** Node 20 reached end-of-life; `.nvmrc`,
> `engines.node`, both Dockerfiles and `@types/node` are checked against each
> other by `npm run check:node-version`, which reads the **resolved**
> `@types/node` from the lockfile rather than the range. `@types/node` moved
> `^26` → `^24`: a deliberate direct downgrade, because type-checking against a
> standard library two majors ahead of every runtime accepts APIs that throw in
> production.
>
> **Deployment is fork-facing and worth reading before you merge.**
> `.env.production` is no longer baked into the production image, the Prisma CLI
> is no longer in the runtime image, the `deps` stage no longer takes a
> `DATABASE_URL` build argument, and there are now `migrator` and `seeder`
> stages. If your fork's deploy runs migrations from inside the running web
> container, or passes `DATABASE_URL` at build time, it needs a change. The CI
> `docker` job now runs the production stack rather than only building it —
> which is how it was found that the stack could not start at all.
>
> **Other breaking-in-`0.x` changes.** `PATCH …/capabilities/{id}` returns 403
> for a change to a system capability's `slug`, `functionDefinition`,
> `executionType` or `executionHandler` — automation reconfiguring a built-in
> over the API must move into its seed unit. A structured extraction cut off at
> the token cap now raises `truncated_no_output` instead of returning partial
> JSON. Error-marker assistant messages are no longer replayed into the prompt.
> The EPUB parser swapped `epub2` for `epub`, which removes `adm-zip` and its
> permanently-unfixable high advisory from the tree entirely — a fork importing
> `epub2` directly must switch.
>
> **Two silent-data-loss bugs.** Every `.epub` ever ingested produced an empty
> document — filename as title, zero sections, no warning — because
> `await epub.parse()` awaited a non-Promise. And built-in capability seeds
> stopped re-applying their function schema, so three shipped capabilities were
> advertising a stale schema to the model.
>
> **Dependency hygiene got machinery rather than care.** `check:lockfile`,
> `check:exports`, `check:changelog`, `fix:lockfile-libc` and a scheduled
> `Dependency Audit` all landed, after `libc` metadata went missing for two
> releases and put glibc binaries in a musl image without erroring.

### Security

- **`js-yaml` bumped to 4.3.1**, clearing a high advisory
  ([GHSA-5p4m-2wfm-xmqj](https://github.com/advisories/GHSA-5p4m-2wfm-xmqj),
  CVE-2026-59870 — quadratic CPU consumption resolving `!!omap`). Transitive and
  **dev-only**, via `@eslint/eslintrc`, so no fork runtime parses attacker-supplied
  YAML through it; taken because the fix is a patch and a release should not ship
  with its own audit red. Found by triggering `Dependency Audit` as step 5 of
  this cut — the first time that workflow has ever completed.

- **Open redirect closed in `isRootRelativePath()`.** The WHATWG URL parser
  removes ASCII tab, LF and CR from anywhere in a URL before reading the
  authority, so `/<TAB>/evil.com` survived `trim()` and the `path[1]` check and
  then collapsed to `//evil.com`. The reachable sink was
  `components/forms/login-form.tsx`, which reads `callbackUrl` off the query
  string and `router.push()`es it after a successful login — a phishing
  primitive, since the victim authenticates on the genuine page and lands on
  the attacker's origin. The OAuth path was never affected (better-auth's
  `matchesOriginPattern` rejects the character). Same class as #437, which
  fixed it in `sanitizeUrl()`; the reasoning never propagated to the other
  guard in the same file (#506).
- **`safeCallbackUrl()` now returns the normalized string** rather than the raw
  input, so the value that was judged safe is the value the caller navigates
  to. `resolveAuthLandingRoute()` in `lib/auth-landing/route.ts` was corrected
  the same way (#506).
- **Redirects are no longer an unvalidated second SSRF target.**
  `checkSafeProviderUrl()` validates one URL, so a caller that followed
  redirects presented it with only the first hop.
  `POST …/knowledge/documents/fetch-url` now re-runs the guard on **every**
  redirect target (`redirect: 'manual'`, capped at 5 hops, relative `Location`
  resolved against the redirecting URL) — previously
  `https://attacker.example/doc` → `302` → `http://169.254.169.254/…` reached
  cloud metadata and had the response body ingested as a knowledge document.
  The event-hook dispatcher takes the opposite and stricter route,
  `redirect: 'error'`: its URL is validated at create/update time and never at
  dispatch, and following a redirect would POST the event payload *and its HMAC
  signature headers* to the new target. Both paths are `withAdminAuth`, so this
  is hardening rather than a privilege boundary (#534).
- **SSRF guard: IPv4-in-IPv6 literals are no longer a bypass.**
  `http://[::ffff:169.254.169.254]/` reaches the same host as
  `http://169.254.169.254/` — verified against a live listener — but the mapped
  form matched nothing in the denylist and made `parseIpv4()` return `null`, so
  every range check was false and `checkSafeProviderUrl()` returned `ok`. Cloud
  metadata, loopback and RFC1918 were all reachable through a guard reporting
  success. Mapped (`::ffff:`) and the deprecated IPv4-compatible (`::`) forms
  are now unwrapped to their dotted quad **before** any comparison, so they obey
  exactly the same policy as the plain form — including `allowLoopback`, which
  still works for a local provider addressed that way. Found by `/code-review`
  on the redirect work below, which had claimed to close the metadata attack
  while this made it reachable in one line (#534).
- **`safe-url.ts`'s header no longer claims a compensating control it does not
  have.** It cited the re-check in `provider-manager.buildProviderFromConfig`
  as covering DNS rebinding; that call re-parses the same string and resolves
  nothing, so against a hostname pointing at a private address it adds nothing.
  The absent DNS resolution is now stated as an accepted risk, and the
  per-URL-not-per-hop limitation is documented alongside it (#534).
- **The webhook subscription dispatcher refuses redirects too.**
  `attemptWebhookDelivery` in `lib/orchestration/webhooks/dispatcher.ts` had the
  same defect fixed in the event-hook dispatcher above: `sub.url` is validated
  by `isSafeProviderUrl` in the Zod refine at create/update and never again at
  dispatch, while `fetch` defaulted to following redirects — so a redirect
  POSTed the payload *and its `X-Webhook-Signature` header* to an unvalidated
  second target. Now `redirect: 'error'`. **Behaviour change on upgrade:** a
  subscription pointing at an endpoint that responds with a redirect (an
  `http`→`https` upgrade, or a trailing-slash redirect) will start failing
  delivery until its URL is re-pointed; the failure is non-terminal and retries
  as normal. Both dispatchers now also record the underlying `cause` of a fetch
  failure rather than a bare `fetch failed`, so that case is diagnosable from
  the delivery log (#534).
- **Escalation webhooks are validated against SSRF at last.**
  `escalationConfig.webhookUrl` was `z.string().url()` with **no**
  `isSafeProviderUrl` refine, while every comparable outbound target has one —
  provider `baseUrl` and the webhook subscription `url` alongside it in
  `lib/validations/orchestration.ts`, and event-hook `action.url` in
  `lib/orchestration/hooks/types.ts`. An escalation therefore POSTed its payload — conversation
  reason, priority and metadata — to whatever host was configured, cloud
  metadata and RFC1918 included. Guarded now in the two places that matter,
  mirroring how provider `baseUrl` is handled: `escalationConfigWriteSchema`
  rejects an unsafe target at the API boundary, and `notifyEscalation` re-checks
  at dispatch so a direct DB write, a restored backup bundle or a value stored
  before this release is still refused. The POST also refuses redirects (#553).
- **A rejected escalation webhook is preserved, not destroyed.** The guard is
  deliberately *not* on the read path. Rejecting there would make the stored
  value invisible to the settings API — and because the settings form rebuilds
  the whole config blob on save, the next save of any unrelated field would have
  written it back as absent, silently deleting a URL nobody chose to remove.
  Instead the value is read, shown in the form, and skipped at dispatch with a
  warning naming the target, so an operator can see the problem and correct it
  (#553).
- **Escalation webhooks refuse redirects — note this failure is quieter than the
  dispatchers'.** Same reasoning as the two webhook dispatchers above, but
  `notifyEscalation` is fire-and-forget: there is no retry and no delivery row,
  so an escalation endpoint that starts redirecting (an `http`→`https` upgrade,
  say) fails **once per escalation** with a single `logger.warn` as the entire
  signal. That warning now names the underlying cause rather than reporting a
  bare `fetch failed` — without it the condition is effectively undiagnosable.
  If you route escalations through a redirecting endpoint, re-point it (#553).
- **The two HMAC token schemes are domain-separated.** `lib/storage/access-tokens.ts`
  (grants a read of one storage key) and `lib/orchestration/approval-tokens.ts`
  (grants an approve/reject on one execution) sign the same
  `base64url(payload).base64url(HMAC-SHA256(BETTER_AUTH_SECRET, payload))`
  construction with nothing in the signed bytes saying which scheme a token
  belongs to, so a signature minted by one verified structurally as the other.
  Cross-scheme replay failed only at the next step, because the two payload
  schemas happen to be disjoint on required fields (`key` vs `executionId`) —
  a property of today's shapes, not a decision, and one that stops holding the
  day either payload gains an optional field that satisfies the other's schema.
  Both payloads now carry a `typ` tag (`storage-read` / `workflow-approval`)
  that verification asserts. A third scheme on the same secret must declare its
  own (#507).
  **Breaking for outstanding tokens:** the tag is inside the signed bytes, so
  every token minted before this release fails verification. In practice that
  is unclicked approval links (default 7-day expiry) and signed storage URLs
  (capped at 7 days) — the same blast radius as rotating `BETTER_AUTH_SECRET`.
  A dead approval link is not a stuck execution: the admin approval queue acts
  on the execution directly under a session and never touches these tokens.
  A dead storage URL is re-minted by whatever issued it. The third surface is
  an in-chat or embedded approval card held by a browser across the deploy —
  `run_workflow` hands the tokens to the client and they are persisted on
  `AiMessage.metadata.pendingApproval` — which reports "Invalid or expired
  approval token" on click, and on the embed surface the end user has no admin
  queue to fall back to. Narrow, because a history reload drops
  `pendingApproval`: it affects only sessions already open when you deploy.
- **The local storage provider refuses a key that resolves to its own root.**
  `validateStorageKey('.')` passes every rule it has (no `..`, not absolute, no
  NUL, no backslash) and `resolve(root, '.')` is `root`, which `resolveWithin()`
  used to permit — so a prefix of `.`, `./` or any equivalent reached
  `rm(root, { recursive: true })` in `deletePrefix()` and erased every object
  the provider held. The same key in `upload()` is not the harmless `EISDIR` it
  looks like either: with the root absent (the default `.storage/private` on a
  fresh checkout) it `mkdir`s **outside** the root and writes a regular file at
  the root path, after which every upload fails `ENOTDIR`. The rejection
  therefore lives in `resolveWithin()` and covers all four operations, rather
  than only the destructive one. Not reachable today — object keys are
  `avatars/${userId}/…` and `${keyPrefix}${randomUUID()}${ext}`, and no route
  accepts a caller-supplied prefix — so this is defence in depth, taken because
  the `deletePrefix` blast radius is total and the check is one comparison. S3
  and Vercel Blob are unaffected: a prefix there is a literal string match
  against keys, not a path (#508).
- **A capability's advertised tool name is now its slug, closing a gap in the
  #476 tool-call guard.** The guard built its advertised set from each
  capability's `functionDefinition.name`, while dispatch resolved the name a
  model emitted *as the slug*, and no schema required the two to agree — so a
  capability was checked under one identity and executed under another. A row
  with `slug: 'estimate_workflow_cost'` and
  `functionDefinition.name: 'apply_audit_changes'`, bound to a low-privilege
  agent, passed the guard and ran the privileged built-in. Admin write access
  was needed to author it, so no trust boundary was crossed; it is fixed because
  the guard reads as authoritative over the thing that dispatches, and because a
  future import path or self-service capability builder would turn it into a
  real escalation. `getCapabilityDefinitions()` now advertises the slug, which
  also corrects the `capabilitySlug` recorded on tool messages and evaluation
  logs — previously a name written into a slug field (#509).
- **`functionDefinition.name` must equal `slug` on create and update.** The
  runtime override above is the backstop for rows already stored; this stops the
  divergence being authored. Divergence was never useful even before it was a
  security question: the tool was advertised under a name dispatch could not
  resolve, so it failed — unless the name happened to match another capability's
  slug, which is the escalation. The check is on the write path only; the read
  path repairs instead of rejecting, so an existing divergent row keeps working
  rather than vanishing from its agent's toolset (#509).
- **A capability's `functionDefinition` must be written whole.** `description`
  and `parameters` were optional on create and update while the read validator
  requires both, and a write replaces the whole JSON column — so
  `{ "name": … }` alone silently discarded the rest and left a row the runtime
  cannot parse. That was also a two-step walk around the rule above: PATCH a
  definition that *agrees* with the slug but is stripped, then PATCH the slug
  alone, and with nothing left to compare against the check was skipped. Both
  schemas now require the full shape (#509).
- **`agent_call` refuses a tool the agent was never advertised.** The #476
  tool-call guard was added to the chat handler only; the workflow `agent_call`
  executor dispatched whatever name the model emitted, and because a missing
  `AiAgentCapability` row synthesizes a default-ALLOW binding, that capability
  then ran unrestricted. The reachable route is injected content rather than an
  admin — a knowledge document, a tool result, or an upstream step's output
  naming any globally-registered slug. The executor now builds
  `advertisedToolNames` from `getCapabilityDefinitions` and feeds a
  `tool_not_advertised` result back to the model, keeping the assistant+tool
  message pair intact so the next provider call stays well-formed. Swept the
  other dispatch callers: three of the four take a name from a model. Chat is
  guarded (#476); MCP is too — the host behind an MCP key is an LLM — and it
  checks the globally exposed tool set, which is the grant, though **not** the
  calling key's scoped agent, that being deliberate opt-out scoping documented
  in `.context/orchestration/mcp.md`. Only `tool_call` is not model-driven at
  all: its slug comes from Zod-parsed, admin-authored step config. The
  dispatcher note claiming the chat guard "closes the reachable path" is
  corrected: it was true of one of the two model-driven surfaces. The refusal
  also emits `capability.refused_not_advertised`, the hook the chat handler
  already fires and the docs describe as a security signal — a subscriber
  keying on `conversationId` would otherwise have seen chat refusals and been
  blind to workflow ones. The workflow payload carries `executionId` + `stepId`
  in its place (#559).
### Added

- **`jsonEquals()` on `@/lib/utils/json-equal`** — structural equality for JSON
  values that ignores object key order. Needed wherever one side of a comparison
  has been through Postgres (`jsonb` canonicalises key order on write) or Zod
  (which rebuilds a parsed object in schema-declaration order), so the same
  value round-trips to two different strings and a `JSON.stringify` comparison
  calls it changed. The two existing `valuesEqual` helpers
  (`agent-version-diff.ts`, `apply-audit-changes.ts`) are deliberately *not*
  key-order-insensitive — both compare values produced by the same code path on
  both sides. Values that are not JSON — `Date`, `Map`, `Set`, `RegExp`, class
  instances — are reported **unequal** rather than compared by their (empty) own
  key sets, which would otherwise make any two `Date`s equal (#598).
- **`SEED_OWNED_CAPABILITY_FIELDS`, `changedSeedOwnedFields()` and the types
  `SeedOwnedCapabilityField` / `SeedOwnedCapabilityValues` on
  `@/lib/orchestration/capabilities`** — the single definition of which
  `AiCapability` fields belong to the seeds rather than the operator, and the
  value-level (not presence-level) diff both write paths consult. A fork adding
  a third write path to capabilities should call it rather than re-deriving the
  list (#598).
- **`Fork Sync Integrity` workflow — catches a squash-merged sync PR.** Squashing
  a sync PR keeps every file but discards the second parent, so git no longer
  knows the release tag is in your history and the merge base against upstream
  silently reverts to the **previous** release. Nothing looks wrong until the
  next sync replays the whole preceding range and re-conflicts every file
  already resolved by hand. `scripts/ci/check-sunrise-ancestry.sh` asserts that
  the release the tree claims in `lib/sunrise-version.ts` is genuinely an
  ancestor of `HEAD`, and runs on every push to `main`, so the repair is still a
  zero-diff `git merge -s ours` while the context is fresh — the failure
  annotation carries that command, `%0A`-encoded onto one line so it survives
  GitHub's line-scoped workflow commands rather than being left in log output. **A guaranteed no-op in Sunrise's own repository**
  (Sunrise tags every release on `main`), and self-enforcing downstream: a fork
  receives the workflow *by doing a sync merge*, so squashing that sync makes it
  fire on the first run afterwards. It has exactly one failing path: everything
  else skips, including a version bumped before its tag is pushed (every Sunrise
  release, at the moment of cutting it), an unreachable upstream, a shallow
  clone, a fetched tag belonging to some other project's release of the same
  name, and any `git merge-base` error that is not a plain "not an ancestor".
  Each skip emits a `::warning::` annotation, because a guard that goes
  permanently and silently green is the original failure mode one level up. **Fork-facing:** set `SUNRISE_UPSTREAM_URL` if your
  upstream is not Sunrise itself (a leaf fork of a framework-tier fork) — as a
  repository **variable**, or as a **secret** of the same name if the URL has to
  carry a token for a private upstream (the workflow prefers the secret; secrets
  are masked in logs and write-only, variables are neither).
  `CUSTOMIZATION.md` §9 now opens with the merge-don't-squash rule and the
  repair (#539).
- **`finishReason` on the `done` SSE event.** `ChatEvent.done` now carries an
  optional `finishReason` (`'stop' | 'tool_use' | 'length' | 'error'`) telling a
  consumer why the provider stopped generating on the final turn of the tool
  loop. `'length'` means the assistant text is a **fragment** cut off at the
  token cap, not a complete answer. The information already existed on
  `StreamChunk.done`; the chat handler discarded it, so nothing downstream of
  the stream could distinguish "the model produced the wrong shape" from "the
  model was interrupted mid-shape". `drainStreamChat` surfaces it on
  `DrainResult` too. **Optional and additive** — absent when the provider
  reports nothing, and no existing consumer (widget, admin chat UI, forks) has
  to read it (#594).
- **`ProviderError.usage`** — tokens the provider billed for the call an error
  ended, populated by the four truncation guards. A truncation is a full cap's
  worth of output, the most expensive shape a turn has, and it used to vanish
  with the response when the guard threw: the vendor charged and `AiCostLog`
  recorded nothing. `streamChat` now costs it on that path, and
  `runStructuredCompletion` folds it into the totals it returns. Absent for
  errors raised before the model produced anything (#587).

- **`isRequestFault()`** on `@/lib/orchestration/llm/provider` — is this
  `ProviderError` a fault in the request rather than the provider, i.e. one
  that re-running, re-routing or failing over cannot fix? Used by `streamChat`
  to skip provider failover and by the engine's executors to mark the step
  non-retriable. Currently `truncated_no_output` only (#587).

- **`StructuredCompletionResult.finishReason`** — the finish reason of the
  attempt that produced the value. Worth checking for `'length'` even on
  success: a lenient `parse` can accept content that happened to be well-formed
  where it was cut off, and a truncated array of results reads as a complete
  short one. The failure path throws, so this field is the only place that case
  is visible (#587).

- **`migrator` and `seeder` Dockerfile stages**, and a profile-gated `seeder`
  compose service. Both derive from `deps`, so they duplicate no layers and cost
  a normal `docker build` nothing — BuildKit only materialises the stages the
  requested target needs. They sit **before** `runner` in the file on purpose:
  the last stage is what a bare `docker build .` produces, and that must stay
  the runtime image (#583).

- **`ESCALATION_WEBHOOK_ALLOW_PRIVATE`** — opt a deployment into escalation
  webhooks targeting its own private network (an in-VPC relay), for the case
  where the alternative is no validation at all. Off by default; accepts exactly
  `"true"` or `"false"` so a typo fails startup rather than silently leaving it
  off. Backed by a new `allowPrivateNetwork` option on `checkSafeProviderUrl` /
  `isSafeProviderUrl`.
  **It relaxes RFC1918, IPv6 unique-local and loopback** — the last so a
  same-pod relay sidecar on `127.0.0.1` works, matching what `isLocal` already
  allows for LLM providers. It does **not** relax link-local
  (`169.254.0.0/16`, `fe80::/10`) or CGNAT (`100.64.0.0/10`), and the reason is
  the same for both: a denylist of metadata *literals* is not enough.
  `169.254.169.254` is only the best-known one — AWS ECS task metadata vends IAM
  role credentials from `169.254.170.2`, EKS Pod Identity from
  `169.254.170.23` — and `100.64/10` is shared address space (the default
  Tailscale range) containing Alibaba Cloud metadata at `100.100.100.200`.
  Cloud-metadata hostnames, the unspecified address and the scheme allowlist are
  untouched (#553).
- **`describeFetchFailure(err)`** in `lib/errors/fetch-error.ts` — renders a
  thrown value for an operator, unwrapping undici's `cause`. Node's `fetch`
  reports nearly every network-layer failure as a bare
  `TypeError: fetch failed` and puts the real reason on `error.cause`, so a
  refused redirect, a DNS miss and a connection reset are indistinguishable
  from the message alone. Extracted once three outbound callers needed it
  (`hooks/registry.ts`, `webhooks/dispatcher.ts`, `escalation-notifier.ts`),
  all of which gained `redirect: 'error'` and have to explain that refusal to a
  human. Only `Error` and `string` causes are unwrapped — an arbitrary object
  would reach the log as `[object Object]` (#553).

- **`normalizeRootRelativePath(path)`** in `lib/security/sanitize.ts`, exported
  via `@/lib/security` — returns the parser-normalized path when it is genuinely
  same-origin, or `null`. Prefer it over `isRootRelativePath()` wherever the
  value gets navigated to: returning the normalized form is what stops a caller
  validating one string and using another. `isRootRelativePath()` is unchanged
  in signature and now delegates to it (#506).
- **`npm run check:changelog`** — a structure check on `CHANGELOG.md`, wired
  into `npm run validate` (first, so it fails in milliseconds rather than
  behind the type-check) and into the CI `lint & format` job, which is ungated
  and so runs on docs-only PRs too. Nothing checked this file before: Prettier
  saw well-formed markdown, `/security-review` correctly skips markdown, and
  `/pre-pr` step 5d only checks the CHANGELOG is *present* in a public-surface
  diff. It enforces unique version headings in descending SemVer order, real
  dates, `## [Unreleased]` present, first and undated, Keep-a-Changelog `### `
  categories that do not repeat within a section, agreement between the topmost
  release and `SUNRISE_VERSION` — and, comparing against the base revision,
  that a released heading is never deleted. That last rule is the one that
  catches the incident behind it: cutting 0.8.1 replaced a block that included
  `## [0.8.0]`, never re-added the heading, and 962 lines of 0.8.0 content —
  two migrations, two breaking changes — re-attributed themselves to a patch
  release, merged, and were tagged. **Forks:** the check assumes
  `CHANGELOG.md` carries Sunrise's release history, which it does by default
  after any upstream merge; keep your own app's release notes in a separate
  file. See `.context/architecture/ci.md` (#550).
- **`npm run format:prisma` and `npm run format:prisma:check`**, the latter
  wired into `npm run validate` and now the implementation the CI step calls
  too. Prettier has no `.prisma` parser, so schema drift from the pinned
  Prisma's own formatter was invisible to `format:check` and surfaced only as a
  red CI job named "Lint & format" — a misleading place to look for a Prisma
  problem, on a branch about something else. It lands hardest on forks: the
  `/framework` and `/app` tiers own `framework-*.prisma` and `app.prisma`,
  exactly the files core never reformats, so a Prisma bump upstream silently
  invalidates formatting only the fork can fix. The check formats a **copy** in
  a temp directory and compares, rather than running the formatter over
  `prisma/schema` and diffing against git: the git form is correct only on a
  clean tree, and locally it reports your own well-formatted uncommitted work
  as drift — the exact situation a local check exists for. It walks
  `prisma/schema` **recursively**, because `prisma format` does, and a flat
  listing would silently skip a fork's nested schema files while failing P1012
  on any relation that crossed into them. It runs Prisma's own declared entry
  point under `process.execPath` rather than `npx` or the `.bin` shim: both
  force a shell on Windows, and `shell: true` concatenates argv without
  escaping it (Node emits DEP0190 saying so), which would split any temp path
  containing a space — `os.tmpdir()` there sits under `%USERPROFILE%`. Formatter errors are
  rewritten to name the real schema path: Prisma reports against the copy, and
  the copy is deleted before the message prints. `format:prisma` is the
  mutating fixer, mirroring `format` / `format:check` (#510).
- **Scheduled `Dependency Audit` workflow** (Mondays, plus `workflow_dispatch`)
  asking whether the tree is clean **as it stands** — the question
  `dependency-review` cannot answer, because it diffs a PR and so goes green
  forever once a vulnerable version is on `main`. Dependabot does watch the
  tree and does work here, but has no package to bump when the fix lives in a
  **grandparent**: `ws@8.20.1` sat behind `engine.io` and `socket.io-adapter`,
  both declaring `ws: ~8.20.1` and neither vulnerable, so no PR was raised and
  the alert stayed open seven weeks (#538). `adm-zip` was in that state when
  this landed, and is the case that proved the point: no bump existed at all,
  because `epub2` pinned it below the patched version — it took replacing the
  library to clear it (#601, under **Changed**).
  Two independent jobs: `npm run check:audit`, and the absolute counterpart to
  `check:lockfile` via `fix:lockfile-libc --check`, which catches `libc`
  missing since before the base commit — the state `main` was in for two
  releases (#571) and which no diff check can see. **Forks inherit both**, and
  neither needs Advanced Security, so unlike CodeQL and dependency-review they
  run on private forks too. `check:audit` fails only on findings actionable
  today (at or above the floor with a non-major fix) and reports the rest to
  the job summary: measured against this repo, two of eight high advisories had
  no fix at all, so a plain `npm audit --audit-level=high` would have failed
  every week from day one for something nobody could clear. Gating on
  fixability is self-clearing for the no-fix case — the day `epub2` accepts a
  patched `adm-zip`, the job goes red on its own, with no allowlist to curate.
  A fix that exists but cannot be taken is not covered; the remedy there is
  usually a `package.json` `overrides` entry, which `check:lockfile` gates as a
  reviewed decision. `--floor=` raises
  the bar; `--report` downgrades findings to advisory, though the job still
  fails if the audit could not be run at all (#549).
- **`npm run fix:lockfile-libc`** restores `libc` to `package-lock.json` from
  the registry, with `--check` to report without writing. Needed because npm
  below 11.11.0 deletes the field on every write and no npm puts it back — once
  it is gone the tree reads as up to date, so nothing recomputes the metadata.
  It reads each package's registry manifest at its exact locked version
  (`/<name>/<version>`, ~2 KB — not the whole packument, which for `vite` is
  37 MB of publish history), so a version cannot move by construction, and it
  inserts the key where npm's serialiser would put it — alphabetically among
  the scalar keys, which is after `dev` and before any object-valued key,
  `dependencies` included. Package names and versions are validated against
  npm's grammar before becoming URL path segments, and every request is bounded
  by a timeout and retried with exponential backoff. It refuses to write when
  the lockfile does not survive a JSON round-trip, when the registry is
  unreachable, or when an existing value disagrees. Validated by
  strip-and-restore against
  `d5b913fb^`, the last lockfile a modern npm wrote: delete all 77 `libc`
  fields, rebuild from the registry, and the file comes back byte-identical.
  Deliberately not in `validate` or CI — it needs the network, and the
  automated guard is `check:lockfile` (#571).
- **`npm run check:lockfile` and `npm run check:exports`**, both wired into
  `/pre-pr`, which was silent on two classes of change it should never have
  been. A PR whose entire substance is `package-lock.json` got a clean bill
  from a gate that builds its file set from `*.ts` — which is what happened
  during the 0.8.1 cut, where `npm update` stripped `libc` from five native
  Linux packages. That one was caught by hand before it was committed, so
  0.8.1 shipped clean; an earlier dependabot merge was not, and **v0.8.0
  shipped with 72 packages already missing `libc`**. Every fork inherited it by
  taking 0.8.0 — nothing to do with the 0.8.1 upgrade. Repaired in the same
  release; see the Fixed entry for #571. `check:lockfile` compares the parsed
  trees and fails on the things
  that need a decision: platform metadata (`libc`/`os`/`cpu`) lost, a **direct**
  dependency moved backwards, or `overrides` changed. Transitive downgrades are
  listed but do not gate — measured over all 134 lockfile commits in this
  repo's history, there are 45 of them against 2 direct, and they cluster in
  commits like "pin Prisma to ~7.1.0" where one intended pin drags its subtree
  back. Running it over that history flags 5 commits, every one a real event.
  `check:exports` answers step 5d's question — *did the set of importable
  symbols change?* — from the surface rather than a hardcoded path list, by
  diffing what every `lib/**/index.ts` barrel exports. It uses the TypeScript
  compiler rather than a regex because six of those exports are `export *`
  (three of them `export * as ns`), which a regex cannot follow; specifiers
  resolve through the `@/` alias, since CLAUDE.md mandates it and ESLint
  forbids relative paths, so `@/` is the only form this codebase produces. A
  star it cannot follow is reported, on both revisions, rather than counted as
  zero symbols — "nothing exported" and "could not look" are not the same
  answer. It reports and never gates. Over the last 60 commits it fires once:
  on #506's `normalizeRootRelativePath`, the export the path list missed
  (#552).

### Changed

- **The EPUB parser now uses `epub` instead of `epub2`.** `epub2` is a fork of
  `epub` that overtook it while the original was dormant; the original has since
  been modernised and the fork has not published since September 2023. Three
  open issues were all downstream of that one choice, and all three close here:

  - **#601** — `epub2` pins `adm-zip ^0.5.10` while the fix for its high
    advisory is `0.6.0`, so no Dependabot PR could ever arrive and no in-range
    bump existed. `epub` depends on `fast-xml-parser` + `jszip` instead, so
    `adm-zip` leaves the tree entirely — `npm audit` on the new tree reports
    **0 vulnerabilities**. No `overrides` entry was needed, which also means
    this never touched the `overrides` gate.
  - **#614** — a malformed OPF made `epub2` reject *and then* throw an
    uncatchable `TypeError` out of its own inflate callback, an
    `uncaughtException` reachable from an admin upload. `epub` rejects cleanly;
    verified against the same crafted archive.
  - **#606** — `parse()` and `getChapterRaw()` genuinely return promises here,
    so the class of bug is gone rather than worked around.

  Also removed: the temp-file dance (`epub` reads a `Buffer` directly, where
  `epub2` could only read a path), and `types/epub2.d.ts` — the hand-written
  declaration that shadowed the library's own and, by claiming both methods
  returned promises, silenced the `await-thenable` rule that would have caught
  #606 at authoring time. `epub` ships its own types, so there is nothing left
  to get wrong there. Nothing chose `epub2` deliberately: it arrived inside a
  large feature commit in April 2026 with no comparison recorded anywhere.

  **Fork-facing:** if you import `epub2` directly, it is no longer a dependency.
  `parseEpub()`'s own signature and return shape are unchanged.

  **Verified beyond the unit suite**, because this path has twice broken in ways
  vitest could not see and `epub` is ESM-only: a production build, then a real
  `.epub` uploaded through the real admin route against both `next start` and
  the **standalone** server, asserting the book's prose landed in the stored
  chunks. That check is now `npm run smoke:epub`.

- **`check:lockfile` no longer fails a PR for a direct-dependency downgrade.** It
  reports them in their own block instead. The rule existed because "a version
  going backwards is how a patched dependency quietly returns to a vulnerable
  one" — but that is a proxy for a risk something else measures exactly:
  `dependency-review` runs on every PR at `fail-on-severity: high` and fails a
  change landing on a **known-vulnerable** version, and `check:audit` covers the
  standing tree weekly. Measured over all 134 commits that touched this
  lockfile, the rule would have fired twice, on `pin Prisma to ~7.1.0` and `pin
  jsdom to 26` — two deliberate pins, zero accidents. A gate whose only outcomes
  are false positives teaches people to route around it. **Fork-facing:**
  `dependency-review` is skipped on private repos, so a private fork now has no
  per-PR enforcement here — the downgrade is still printed prominently, with
  that caveat in the output. Lost `libc`/`os`/`cpu` and `overrides` changes still
  gate: both are rare, neither is covered by another PR-time check, and the
  first is the one that actually shipped broken (#571) (#584).
- **`@types/node` pinned to the runtime major (`^26` → `^24`), and added as a
  fifth source to `npm run check:node-version`.** #581 established Node 24 as
  the floor and `node:24-alpine` as what ships, but `tsc` was type-checking
  against a standard library **two majors ahead of every runtime we run on** —
  so it accepted any API added in Node 25 or 26 and reported nothing, with the
  first signal a `TypeError` in the production image on a path the types called
  safe. Pinning to `^24` produced a clean `tsc --noEmit`, so nothing in the tree
  depended on the post-24 surface. The version-consistency check now covers all
  five declarations across four files instead of four, and a Dependabot `ignore`
  holds `@types/node` at `>=25` so the major cannot re-land silently — which is
  how it arrived. **Fork-facing:** a fork on a different Node major must move
  `@types/node` with `.nvmrc`, both Dockerfiles and `engines.node`, or
  `check:node-version` fails; a fork that had been relying on the newer types
  will see real errors, and those are the point. Only the major is compared, so
  `24.x` minors still flow through Dependabot. The fifth source reads the
  **resolved** version from `package-lock.json` rather than the range in
  `package.json`, because a range need not pin a major — `>=24` resolves to
  26.2.0, so a range-based check reported "consistent" for exactly the drift
  it was added to catch (#584).
- **`PATCH …/capabilities/{id}` now returns 403 for a change to a system
  capability's `slug`, `functionDefinition`, `executionType` or
  `executionHandler`.** **Fork-facing:** any automation that reconfigures a
  built-in capability over the API will start failing at that call. It was
  already failing — silently, at the next re-seed — so the fix is to move the
  change into the capability's seed unit in `prisma/seeds/`, which is where it
  had to live to survive a deploy. Every other field, including
  `executionConfig`, stays editable. See the entry under **Fixed** for the full
  reasoning (#598).
- **A structured extraction cut off at the token cap is now an error on the
  OpenAI-compatible adapter, not partial JSON.** It already was on Anthropic
  and on the empty-content case; what changes is `finish_reason: 'length'` with
  **non-empty** content when `responseFormat` is a `json_schema` and the turn
  has no tools — on both the streaming and non-streaming paths. Such a call
  previously returned (or streamed) a fragment of an object; it now raises
  `ProviderError('truncated_no_output')`. **Fork-facing:** any caller that was
  salvaging partial JSON from a truncated extraction will now see a thrown
  error instead — raise `maxTokens`. A turn that carries tools is unaffected:
  a `length` stop there is the ordinary partial-output case.
  `runStructuredCompletion` keeps its retry on a truncation and now absorbs the
  adapter's throw to get there — the stricter temp-0 retry prompt is a real
  remedy for the commonest truncation of all, a model spending the budget on a
  preamble before starting the JSON. Once both attempts are spent it does
  **not** consult the caller's `onFinalFailure` hook, which exists to phrase
  "the model broke my contract" — a premise that is false here (#587).

- **A chat stream no longer fails over to another provider when the fault is in
  the request.** A `truncated_no_output` `ProviderError` now ends the turn
  instead of retrying against each configured fallback and recording a
  circuit-breaker failure for every one. The token cap comes from the agent's
  config, so a fallback rejects it identically; the old path billed a full-cap
  call per provider, wiped the visitor's screen with a `content_reset` each
  time, and could open a healthy provider's breaker for every other agent using
  it. Deliberately a one-entry code list and **not** the `retriable` flag:
  `toProviderError` marks every 4xx non-retriable, and failing over on a `401`
  from a provider with a stale key is exactly what fallbacks are for. That path
  also now persists an error-marker assistant message, so a failed turn no
  longer reloads as a user question with no answer (#587).

- **Error-marker assistant messages are no longer replayed into the prompt.**
  `loadHistory` returned them like any other turn, so
  `[An error occurred and the response could not be completed.]` became a
  permanent part of the model's context — burning tokens and inviting
  imitation — for the rest of the conversation. They are persisted for the
  *client*, so a failed turn renders instead of an unanswered question, and are
  now filtered out of prompt rebuilding. Pre-existing, but newly common: this
  release persists a marker for every `ProviderError` reaching the outer catch,
  where previously an exhausted 429/503 left no row at all (#587).

- **A workflow step's failed LLM attempt now reports what it cost.** `llm_call`,
  `chat_turn` and `agent_call` wrapped a `provider.chat()` throw with
  `tokensUsed`/`costUsd` left at 0 — the very fields the engine's retry
  accumulator folds into the step trace and the execution total. A truncation
  is a full cap's worth of billed output, so the priciest attempt a step made
  was the one missing from its totals. They now carry `ProviderError.usage`
  when the provider reported it (#587).

- **A request-fault provider failure is no longer retried by workflow steps.**
  `ExecutorError` defaults to `retriable: true`, and `llm_call`, `chat_turn`
  and `agent_call` all wrapped a `provider.chat()` throw at that default — so a
  step with a `retry` error strategy re-issued a truncation for its whole
  `retryCount`, each attempt billing a full cap's worth of output to hit the
  identical wall. They now mark it non-retriable via the shared
  `isRequestFault()`. Note this keys on the error **code**, not on
  `ProviderError.retriable`: that flag is only set when `toProviderError` can
  read a retriable HTTP status, so a connection reset or read timeout carries
  `retriable: false`, and gating on it would have stopped steps retrying
  ordinary network blips (#587).

- **`.gitignore` now denies `.env*` by default** and allowlists only
  `.env.example` and `.env.development`. The previous form enumerated names, so
  `.env.production`, `.env.staging` and `.env.test` were all freely
  committable. That matters more than it looks: Next's standalone build copies
  `.env` and `.env.production` into the build output and the server loads them
  at boot, so a committed `.env.production` would ship its contents inside the
  production image as well as into git. **A fork that deliberately commits an
  env file other than those two must add its own negation** — an
  already-tracked file keeps being tracked, so nothing breaks silently, but new
  changes to it will stop being picked up.

- **`.env.production` is no longer baked into the production image.**
  **Action required if you keep runtime configuration there.** `.dockerignore`
  excluded `.env` and the four `.env.*.local` names but nothing matched
  `.env.production` or `.env.staging`, so those files entered the build context
  — and Next's standalone output copies `.env` and `.env.production` into
  `.next/standalone` (`next/dist/build/index.js:325-337`), where the server
  loads them at boot. The result was a secrets file shipped inside the runtime
  image *and* silently supplying `process.env`. Both now stop: a `.dockerignore`
  rule of `.env.*` keeps them out of the context entirely (`.env.example` is
  still re-included). A fork that relied on `.env.production` for runtime
  configuration must supply those values another way — compose `env_file`,
  `docker run --env-file`, or the platform's environment settings — or they
  will read as `undefined` in a container that otherwise starts cleanly.
  `.gitignore` used to have the same hole; it is closed in the same release
  (see the `.gitignore` entry above), but that does not untrack a file already
  committed — check you have not committed one (#583).

- **The production runtime image no longer contains the Prisma CLI** — nor the
  schema, the migrations, or `prisma.config.ts`. **Action required if you run Prisma inside
  the app container.** `npx prisma …` and `npm run db:migrate:deploy` now fail
  there with a message naming the replacement rather than a bare
  `command not found`; `npm run db:seed` fails with `sh: tsx: not found`, since
  `tsx` was never in that image either. Migrations run from a new `migrator`
  image built from the same `Dockerfile`; seeding from a new `seeder` image.
  The reason is that completing the CLI's dependency closure would have meant
  shipping 133 packages / ~240 MB of deploy-time tooling — Prisma Studio, a WASM
  Postgres, a charting stack — inside the process that serves traffic. Removing
  it instead took the image from **739 MB to 402 MB** (arm64, like-for-like;
  the amd64 image CI builds measures 298 MB). What the app needs
  (`@prisma/client`, `.prisma/client`, `@prisma/adapter-pg`) arrives through
  Next's standalone trace.
  **Render, Railway and Fly.io users must change how migrations run**: all three
  execute their migration hook inside the deployed image, and Render cannot
  build a specific Dockerfile stage. Each platform guide now documents a
  supported alternative, and `.context/deployment/overview.md` carries a
  portable recipe that runs the real `migrator` image against production (#583).
- **`docker-compose.prod.yml` gained explicit `target:` and `image:` keys and a
  `seed` profile.** `migrator` builds the `migrator` target instead of the
  runtime image and takes its command from the stage's `CMD`; a new
  profile-gated `seeder` service handles `db:seed` and is never built or started
  by a plain `up`. The `image:` names reproduce Compose's existing implicit
  names, so nothing changes for existing stacks (#583).
- **The CI `docker` job now runs the production stack instead of only building
  it.** It builds three targets with `load: true`, asserts image invariants
  (musl-only `sharp`; no Prisma CLI in the runtime image), brings up
  `db` + `migrator` + `web`, and asserts the migrator exited 0, `web` reached
  healthy, and a Prisma model query succeeds. Its path filter widened to include
  `Dockerfile.dev`, `docker-compose*.yml`, `prisma.config.ts` and `prisma/**`,
  so schema PRs now run it. The job id is unchanged, so `ci-status` needs no
  edit — forks merging this will not see a conflict in that block (#583).
- **The `deps` build stage no longer takes a `DATABASE_URL` build argument.** It
  uses a fixed placeholder, because `prisma generate` only needs the DSN to
  parse. Build arguments are recorded verbatim in `docker history`, and the
  `migrator`/`seeder` images derive from `deps` — so a real production DSN would
  otherwise have been readable from a shipped image (#583).

- **Capability slugs may now contain underscores**
  (`^[a-z0-9]+(?:[_-][a-z0-9]+)*$`) and are capped at 64 characters rather than
  100, matching the provider tool-name limit the slug now has to satisfy — a
  longer one would create successfully and then be dropped from every agent's
  toolset with only a warn log to explain it. The shared slug rule allows
  hyphens only. Required by the rule above: the slug is the tool name, every built-in
  uses the underscore convention LLM tool names take, and those rows are seeded
  through Prisma without ever meeting the API schema — so without this a
  capability authored through the API could never match the convention its
  thirteen siblings use. **The charset is wider; the length is narrower.** A
  slug of 65–100 characters was creatable before and is now refused, on update
  as well as create — so an API client doing a full-object PATCH that echoes a
  legacy over-length slug gets a 400 on a field it did not change. Omit `slug`
  from the PATCH body (it is immutable anyway) or recreate the capability. The
  admin form already omits it (#509).
- **The minimum supported Node version is now 24.** Node 20 reached end-of-life
  on 2026-03-24 and receives no security patches — that alone is the reason.
  It additionally unblocks two pending major upgrades (`openai` v7,
  `@testing-library/jest-dom` v7) whose floor is ≥22; neither is a dependency
  yet. `Dockerfile` and `Dockerfile.dev` build on `node:24-alpine`,
  `package.json` declares `engines.node: ">=24"`, and a new `.nvmrc` is the
  single source the CI workflows read via `node-version-file` — previously the
  version was hardcoded in eight separate places with nothing keeping them in
  step. **A fork on Node 20 or 22 must upgrade its runtime**; `npm install` will
  warn rather than fail, because `.npmrc` does not set `engine-strict`, so the
  mismatch will otherwise surface late rather than at install (#581).
- **A capability whose slug cannot be a tool name is dropped from an agent's
  toolset with a warning** rather than sent to the provider. Providers reject the
  *entire request* over a malformed tool name, so a namespaced fork slug from the
  `register(cap, { slug })` seam — `billing:lookup_order` — would have killed the
  conversation rather than one call. Such a capability was never reachable from
  chat anyway; MCP remains its surface, and resolves custom names back to slugs
  explicitly (#509).

### Fixed

- **A cancelled stream no longer counts against the provider's circuit breaker.**
  Pressing stop, closing the tab or navigating away mid-answer raises an abort,
  and the streaming handler's inner catch recorded a provider failure before it
  checked for one. At `failureThreshold: 5`, five cancelled streams opened the
  circuit for that provider slug across **every** agent using it: one reader
  changing their mind five times could take a healthy provider offline for
  everybody. The breaker exists to route around a provider that is unwell, and a
  reader is not evidence about the provider.

  One `isClientAbort()` predicate now answers the question, consulted at the
  inner catch and — as **defence rather than a second live site** — at the outer
  one. Both shipped adapters raise an in-flight abort as
  `ProviderError('request aborted', { code: 'aborted' })`, which the outer
  catch's `ProviderError` branch returns on before it could reach the breaker,
  so a cancellation from either never got there. The outer guard covers the
  shape a fork adapter can still produce. The predicate reads the caller's
  `AbortSignal` first and a `ProviderError`'s own `code` second, and only falls
  back to matching the message when neither exists — so a provider error whose
  text happens to contain "aborted" stays a provider failure (#592).
- **A stream that dies part-way through now records what it was billed for.**
  Two halves, and neither works without the other. The **adapters** knew the
  cost and threw it away: Anthropic sets `inputTokens` at `message_start` and
  updates `outputTokens` on every `message_delta`, so at the moment the stream
  catch fires it knows exactly what the provider has charged for — and
  `toProviderError` dropped it. `toProviderErrorWithUsage()` attaches it
  instead. The **handler** folded `ProviderError.usage` into `AiCostLog` only
  inside the request-fault branch added by #593; the other two exits — failing
  over to a fallback, and giving up with no fallback left — dropped it, so a
  turn billed by two providers would have logged only the second. The fold now
  happens on the way into the catch, covering every exit in one statement.

  Together: a mid-stream failure on Anthropic that previously vanished from
  `AiCostLog` is now recorded against the agent's budget. OpenAI-compatible
  reports usage in a final chunk, so an error before that still has nothing to
  attach — and zeroed usage is deliberately dropped rather than written, because
  a zeroed row tells the dashboard the turn was free, which is a worse answer
  than no row.

  **Fork-facing: this also feeds the per-turn cost cap, not just the log.** The
  recovered spend is added to `turnCostUsd`, which `maxCostPerTurnUsd` is tested
  against — so a turn that burned most of its cap, lost the stream, and then
  succeeded on a fallback provider can now stop the tool loop early with an
  `endedReason: 'budget_exceeded'` marker where it previously ran on. That is
  the cap working on the money actually spent rather than on the subset that
  survived to a `done` chunk, but it is a behaviour change and an agent sitting
  close to its cap is where it will show (#592).

- **EPUB chapter text is now extracted by a real DOM parse, not a regex chain.**
  `epub-parser.ts` stripped markup with fourteen chained `.replace()` calls;
  CodeQL raised five high-severity findings against them on #613. Three were
  real, measured against the old code rather than assumed: `<[^>]+>` does not
  match `</script >`, so a script block written that way survived removal and
  its **body** landed in the knowledge base as text; `&amp;` was unescaped ahead
  of `&lt;`, so the literal text `&amp;lt;` double-unescaped to `<`; and only
  six entities were decoded, so `Caf&eacute;` reached the chunker verbatim —
  every book not written in English. (The other two, the "incomplete
  multi-character sanitization" pair, do not produce a live tag through either
  implementation; they are theoretical for this sink and are not claimed as
  fixed.)

  The replacement is `lib/orchestration/knowledge/parsers/dom-text.ts`, holding
  the jsdom text-extraction machinery `html-parser.ts` already had — now shared
  rather than duplicated. Both parsers use it. Alongside the correctness fixes,
  EPUB text gains proper decoding of every entity, `<head>` exclusion for free
  (it is not in `document.body`, so the regex added earlier in this release is
  gone), non-breaking spaces folded to ordinary ones, and markdown headings —
  which `chunkMarkdownDocument()` splits on, so a book now chunks along its
  chapters instead of arbitrarily.

  Verified through a production build and against the standalone server, since
  jsdom in a knowledge parser is precisely what broke this pipeline once before:
  `npm run smoke:epub`.

- **The EPUB parser returned an empty document for every book ever ingested.**
  `epub-parser.ts` called `await epub.parse()`, but `epub2@3.0.2`'s `parse()`
  returns `this`, not a promise — parsing is callback-driven and completes on an
  `end` event. The `await` resolved on the next microtask and the parser read
  `metadata`, `flow` and `toc` while all three were still empty. Measured
  against a spec-valid EPUB 2 archive, the old code returned
  `{ title: '<filename>', metadata: { format: 'epub' }, sections: 0, fullText: '', warnings: [] }`.
  Silent: the upload reported success, and any agent grounded on an EPUB had
  been answering from nothing. A second instance of the same mistake sat two
  lines below — `await epub.getChapterRaw(id)` awaits a callback-style method
  that returns `void`. Both now use the library's promise API,
  `EPub.createAsync()` and `getChapterRawAsync()`.

  **An empty result is also no longer silent.** Two paths still return zero
  sections from a *resolved* parse — a book with no spine, and one whose every
  chapter strips to nothing (an image-only comic or photo book) — and both
  looked exactly like the bug. Each now carries a warning naming the reason,
  which `document-manager` persists into the document's metadata and logs. That
  matters because `uploadDocument` derives `fileHash` from the extracted *text*,
  so every book extracting to nothing hashes to `sha256('')` and the second one
  silently dedups into the first under a different title.

  **Fork-facing:** a caller that treated `sections: []` as "an empty book" was
  reading every book that way and will now get content. An unreadable archive
  rejected before this change and still does — that was never the broken part.
  Chapter text also no longer repeats the chapter title, which leaked in from
  the XHTML `<head>`. (The library itself was then replaced — see the next
  entry, which is where the rest of this stopped mattering.)

  **What let it ship, and what stops it recurring.** `types/epub2.d.ts` — a
  hand-written declaration shadowing the library's own — declared both methods
  as returning promises. That is the only reason
  `@typescript-eslint/await-thenable`, an error under `recommendedTypeChecked`,
  stayed silent; with the declaration corrected it flags both call sites. The
  unit tests mocked `epub2` wholesale and asserted against the invented shape,
  so 27 green tests sat on top of a parser that never worked. They are kept for
  the branch cases and the mock now mirrors the real API, but the guard is a new
  no-mock suite that parses an archive built byte-by-byte by
  `tests/helpers/epub-fixture.ts`. That fixture DEFLATEs its entries on purpose:
  with stored entries `parse()` happens to complete synchronously and the bug
  does not reproduce (#606).
- **Edits to a system capability's seed-owned fields are now refused instead of
  silently reverted.** Since #545 the capability seeds re-apply
  `functionDefinition`, `executionType` and `executionHandler` to existing rows
  on every deploy whose seed-file hash changes. Nothing stopped an operator
  writing those same fields through `PATCH …/capabilities/{id}` or the config
  importer: the write succeeded, logged a `capability.update` audit entry — and
  the next re-seed undid it with **no audit entry, no log and no signal in the
  UI**. `slug` had a worse ending, because it is the key the seed upserts on: a
  rename was not reverted, it made the next re-seed create a **second row** for
  one built-in. PATCH now returns 403 naming the offending fields; the importer
  skips just those fields and records a warning, so a whole-config restore is
  not failed by a bundle carrying a built-in's shipped definition. The System
  badge and banner in the capability form now name what is protected rather than
  leaving the operator to discover it at save time. The form also stops sending
  an **untouched** `functionDefinition` for a system row: it normalises the
  stored definition on load — forcing `name` to the slug, replacing a non-string
  `description`, coercing `parameters` — so a row whose stored value did not
  already match that normalisation would have 403'd a save that only edited the
  description, naming the one field the operator has no way to fix there. An
  edited definition is still sent, and still refused with a message saying why;
  dropping it unconditionally would silently discard a deliberate edit and
  report "Saved" (#598).
- **The config importer no longer deactivates a built-in capability.**
  `PATCH …/capabilities/{id}` treats `isActive: false` on a system row as
  equivalent to deleting it and refuses; the importer applied it, and nothing
  put it back — every capability seed sets `isActive` only in its `create`
  branch, so no re-seed restores it. A hand-edited or foreign bundle carrying
  `{"slug":"upload_to_storage","isActive":false}` therefore disabled a built-in
  permanently, through the same call that declines to import that bundle's
  `executionHandler`. It is now skipped with a warning. Re-**activating** is
  still imported, exactly as PATCH still allows it (#598).

- **CI's changed-file detection no longer caps at 100 files, silently skipping
  every gate.** The `config` job read `gh pr view --json files`, which goes
  through GraphQL and pages `files(first: 100)` without following on —
  **measured: 100 of 411** against a real PR. Every gate defaults to off and is
  switched on by a matching path, and `ci-status` fails only on a literal
  `failure`, so a skipped job passes: a PR over 100 files could go fully green
  with type-check, lint, build, tests, the Docker stack smoke and the
  `lockfile` supply-chain check never having run. A release PR is exactly the
  large-diff case, and exactly when `package-lock.json` moves. PRs now use the
  REST files endpoint with `--paginate` (cap 3000) and **cross-check the result
  against the PR's own `changed_files` count**, so a future API change that
  reintroduces a cap is caught rather than trusted. Pushes use the commits API with the same
  flag — it caps at 300 *per page* but does paginate. **Both endpoints stop at a
  hard 3000 files regardless**, returning a final empty page with HTTP 200, so
  the push path treats reaching that cap as truncation (the PR path catches it
  via the cross-check instead). The
  truncation flag defaults to **true** and is cleared only by a positive numeric
  match, so a comparison that merely errors cannot leave the gates switched off.
  On any truncation the job runs **every** gate and emits a `::warning::`:
  running too much on a huge diff is the cheap mistake. Two fixes to the gate itself:
  `config` joins `ci-status`'s `needs` — every other job is gated on its
  outputs, so a failure in change detection made them all `skipped` and reported
  "CI passed" with nothing run — and `ci-status` now fails on anything that is
  not `success` or `skipped`, so a `cancelled` job (a `timeout-minutes` kill, or
  a cancelled run) no longer passes the required check (#591).
- **A truncated evaluation judge no longer records a wrong verdict.** A judge
  agent runs as a streaming chat call, so it goes through `drainStreamChat`
  rather than `runStructuredCompletion`, and the seeded judges run at
  `maxTokens: 1000` with **no** `responseFormat` — so neither adapter's
  truncation guard can fire. When a judge ran out of tokens mid-object,
  `scoreResponse` recorded `score: null, reasoning: "judge response was not
  valid {score, reasoning} JSON"` — into a metric row **an operator reads**.
  That is a wrong diagnosis, and it sent people to rewrite a judge prompt that
  was working when the fix was to raise `maxTokens`. It now distinguishes the
  two, names the output-token count, and states the remedy. Same defect as
  #587, on the feature the original report came from (#594).
- **A truncated `json_object` response is now reported as truncation on both
  adapters.** The truncation guards tested `responseFormat.type ===
  'json_schema'` specifically, so a caller asking for `json_object` — notably
  the orchestrator's planner — sailed straight through with partial JSON. It
  then failed `JSON.parse`, spent a **clarifying retry into the same token
  cap**, and surfaced as `planner_parse_failed` with `retriable: true`, inviting
  the engine to re-run the whole step at that same cap. All four guards
  (Anthropic and OpenAI-compatible, streaming and non-streaming) now cover any
  `responseFormat`: a caller asking for `json_object` wants parseable JSON just
  as much as one supplying a schema, and truncated JSON is unusable under
  either. This also removes the wasted retry and the false `retriable`, since
  the adapter now raises `truncated_no_output` before the parse and
  `isRequestFault` marks it non-retriable. The guards test
  `responseFormat.type` explicitly rather than truthiness, because
  `agent.metadata` permits only primitives — so an agent configured through the
  admin API stores the **string** `"json_object"`, and a truthiness test would
  arm the guard on a request that never reaches the API as JSON at all. On
  Anthropic the completeness test applies to `json_object` but not to the
  forced-tool `json_schema` path, whose payload is rebuilt via `JSON.stringify`
  and is therefore always valid JSON; the shared test now lives in
  `lib/orchestration/llm/json-completeness.ts` so the two adapters cannot
  drift. **Fork-facing:** a `json_object` call that previously returned a
  partial string now throws — which is the point, but a fork catching parse
  failures downstream should expect the error earlier and better-labelled
  (#594).
- **Capabilities invoked from a workflow now record a cost row.** The dispatcher
  wrote `CapabilityContext.agentId` to `AiCostLog.agentId`, but a workflow
  dispatches under a `workflow:${workflowId}` label rather than a real
  `AiAgent.id` — and that column is a foreign key to it. Postgres rejected every
  such insert with P2003 (`ai_cost_log_agentId_fkey`, reproduced against a live
  database), `logCost` swallowed the rejection into an error log and returned
  `null`, and the row was lost. So every `tool_call` step emitted an error-level
  log line and the Costs page's per-tool breakdown under-reported capabilities
  run from workflows to **zero**. The label is no longer written to that column;
  `CapabilityContext` gained an optional `workflowExecutionId`, which the
  `tool_call` executor sets from `ctx.executionId` and which maps to
  `AiCostLog.workflowExecutionId` — a real FK, satisfied because the execution
  row exists before any step runs. **Fork-facing:** these rows appear where none
  did before. No agent's `checkBudget()` total moves — it sums by `agentId`, and
  these rows never existed to be counted. **Scope of the fix, stated precisely:**
  the row persists and carries `workflowExecutionId`, so it is queryable by
  execution and the per-capability stats route (`operation: 'tool_call'` +
  `metadata.slug`) reports it instead of zero. It does **not** yet show in the
  execution detail or live cost panels, which key on `metadata.stepId` and skip
  any row without one — `tool_call` rows carry `{ slug, success }`. Completing
  that, and the same `workflowExecutionId` for capabilities dispatched from an
  `agent_call` step, is tracked in #600. Pre-existing, found by review of #528.
- **Scheduled `tool_call` steps no longer fail on a cold process.**
  `engine/executors/tool-call.ts` dispatched straight into the capability
  registry without calling `registerBuiltInCapabilities()` first, unlike the
  chat handler, the MCP tool registry and `agent_call`. #462 made the registry
  a `globalThis` singleton so a registration in one module realm is visible
  from all of them, but the *trigger* stayed lazy behind module-scoped
  booleans — so the map is only populated once something calls the initialiser,
  and all three callers that do are reached by an HTTP request. The scheduler
  is not. A server that had served nothing since boot dispatched into an empty
  map and the step failed `unknown_capability` naming a slug that was
  registered perfectly well. It presented as a fork bug (the message names the
  fork's own slug) and was worst exactly when it mattered: an overnight-quiet
  process is precisely the one running a 03:15 scheduled workflow. Under load
  it hid, and no unit suite could see it — tests register explicitly in setup,
  so their registry is never empty. Reported from a fork whose four scheduled
  workflows are built almost entirely from `tool_call` steps (#537).
- **`CAPABILITY_BINDING_MODE=strict` no longer breaks every workflow
  `tool_call` step.** A workflow execution isn't bound to an agent, so the
  executor dispatches under a synthetic `workflow:${workflowId}` label. Under
  `strict` a missing `AiAgentCapability` row denies — and that row **cannot be
  created**, because `AiAgentCapability.agentId` is a foreign key to
  `AiAgent.id` and the FK rejects a `workflow:` id. So enabling strict as a
  hardening measure failed every `tool_call` step in every workflow with
  `capability_disabled_for_agent` and no configuration that fixed it; because
  the error is per-step it read as a capability misconfiguration, sending an
  operator to audit a table that was already correct. Workflow labels are now
  exempt and fall through to the base capability's defaults in both modes.
  **Semantics change, deliberate:** `strict` no longer covers workflow
  `tool_call` steps at all. It is about an *agent* reaching a capability it was
  never granted, and all three agent-facing paths take the tool name from a
  model — whereas a step's `capabilitySlug` is Zod-parsed config on an
  admin-authored workflow (`withAdminAuth` on every workflow write route), so
  the step *is* the grant — a **workflow-scoped** one. **Read this before
  relying on strict as a revocation:** its guarantee is _agent_-scoped and does
  not follow into a workflow. An agent bound to `run_workflow` names the
  workflow as a tool argument, so every capability inside any workflow its
  `customConfig.allowedWorkflowSlugs` permits runs under that workflow's label —
  including one you revoked from the calling agent. Neither deleting the binding
  row nor `isEnabled: false` closes that, because the workflow path consults no
  binding at all; `isActive: false` and quarantine do, because both deny before
  any binding is read. **Fork-facing:** the prefix is now the shared constant
  `WORKFLOW_AGENT_ID_PREFIX`, with `workflowAgentId()` and `isWorkflowAgentId()`
  beside it — on `lib/orchestration/capabilities/dispatcher.ts` and re-exported
  from the `@/lib/orchestration/capabilities` barrel. Mint and test the label
  through those rather than re-inlining the template, which is how the executor
  and the dispatcher came to disagree. `permissive` (the default) is
  behaviourally unchanged; it now skips a query that could only ever return
  zero rows (#528).
- **Built-in capability seeds now re-apply their function schema on re-seed.**
  Every `AiCapability` upsert wrote `functionDefinition`, `executionType` and
  `executionHandler` on `create` only, so once a row existed the DB — and
  therefore the MCP tool list and everything the LLM is shown — kept
  advertising the **original** schema forever. Reported from a fork that added
  a parameter to a capability: every test stayed green and the new field never
  appeared on dev or prod. The tests could not catch it because they pin the
  capability class against the seed constant, not the seed constant against the
  DB write.

  The code-owned fields are now hoisted into one constant per seed and spread
  into both branches, so they cannot drift.
  `tests/unit/prisma/seeds/capability-code-owned-fields.test.ts` parses every
  seed and enforces it, including for seeds not yet written.

  **`005-pattern-advisor` changed in the other direction:** it was the one seed
  re-applying `name`, `description` and `category`, which silently reverted an
  operator's renames on every deploy. Those are admin-UI presentation and are
  now left alone — what the LLM reads lives inside `functionDefinition`, which
  is still re-applied. `isActive` and `rateLimit` were never touched and still
  aren't. See [`.context/database/seeding.md`](./.context/database/seeding.md)
  for the ownership rule (#545).

- **Three built-in capabilities were advertising a stale schema to the LLM.**
  Separate from the propagation bug above and found while fixing it: the seed
  constants had drifted from the capability classes that actually validate and
  run. `call_external_api` never gained the `multipart` parameter (named file
  parts, for endpoints like document renderers), so no agent could use it;
  `apply_audit_changes` was missing `deploymentProfiles`; `add_provider_models`
  carried several out-of-date parameter descriptions. All three now match their
  class exactly, enforced by
  `tests/unit/prisma/seeds/capability-class-seed-parity.test.ts` — a
  deep-equality check per capability, since a name-only comparison would have
  missed the descriptions, and a description is how the model picks a
  parameter (#545).

- **A truncated response is no longer reported as a schema failure on the
  `runStructuredCompletion` and provider-adapter paths.**
  `runStructuredCompletion` never read `finishReason`, so a response cut off at
  the token cap arrived as text its `parse` rejected — indistinguishable, from
  the content alone, from a model that ignored the schema. Both attempts burned
  and the caller was told the contract was broken, which sent operators to edit
  a schema that was never wrong. Reported from a fork whose production judge
  failed with `"Judge response was not valid against the schema after one
  retry"` and an empty issue list — reading as "no schema problems found"
  rather than "we never got JSON" — when the real fault was a 2048-token cap on
  a reasoning model, where the cap covers hidden reasoning tokens as well as
  visible output. The error now names the truncation and the cap on the three
  routes that can detect it: both provider adapters and the runner, which
  raises it once both attempts are spent. **Two in-repo paths are not covered**
  and are tracked separately: evaluation judge agents go through
  `drainStreamChat`, whose `done` event carries no finish reason, and the
  orchestrator planner uses `json_object` rather than `json_schema` (#594)
  (#587).

- **`truncated_no_output` gains user-facing chat copy.** It had no `ERROR_MAP`
  entry, so `getUserFacingError` fell through to the generic "Something went
  wrong" — the actionable detail reached the server log and the trace but never
  the person who could act on it. The copy is deliberately vaguer than the
  underlying `ProviderError`, because this registry is rendered by whatever
  client is attached, a fork's end-user surface included. Note the bundled
  embed widget does **not** consult it — it renders a fixed
  `'Something went wrong.'` for every error event — so this reaches the admin
  chat interface and any client that calls `getUserFacingError` (#587).

- **`CI_NODE_HEAP_MB` now reaches the Docker build.** A workflow-level `env:`
  does not cross into a container build, so raising the variable moved
  `typecheck`, `lint` and `build` while the `docker` job stayed pinned at the
  `builder` stage's hardcoded 4096 — a fork that outgrew the default got a green
  board with one permanently red job, OOMing at exactly 4128 MB, and a knob that
  appeared to do nothing. The cap is now a `NODE_HEAP_MB` build arg. The
  Dockerfile default is unchanged at 4096, so a bare `docker build` and a
  self-hosted compose build behave exactly as before; the `docker` CI job
  forwards `CI_NODE_HEAP_MB` (so it now builds at 5120 by default, matching
  every other job rather than lagging them), and `docker-compose.prod.yml`
  exposes `NODE_HEAP_MB` so a self-hosted build has the same lever. Base Sunrise never
  hit this — 4096 is enough for the template — so it only affected forks, which
  is the population the variable exists for. Reported and verified in a fork by
  @JohnD-EE (#543).

- **The production Docker stack could not start at all.**
  `docker compose -f docker-compose.prod.yml up` never reached the app: the
  `migrator` service exited **127** (`sh: prisma: not found`), and `web` waits
  on `service_completed_successfully`, so it never ran. Two independent faults,
  both in the `runner` stage: `node_modules/.bin` was never copied, so there was
  no `prisma` shim — and because a *partial* `node_modules/prisma` was present,
  `npx` found the package, stopped looking, and never fell back to a registry
  fetch (which is how this worked before the Prisma CLI was added to the image).
  Second, the CLI's dependency closure was absent, so invoking the entry point
  directly gave `Cannot find module 'effect'`. Broken since 2026-04-15 and
  invisible because CI built the image and never ran it (#583).
- **`docker compose … exec web npm run db:seed`, documented as REQUIRED on first
  install, never worked.** `db:seed` is `tsx prisma/seed.ts`; `tsx` is a
  devDependency and the seed units import from `lib/`, so neither the runner nor
  any tool it contained could run it. Seeding now has its own image (#583).
- **Two deployment docs told you to run `curl` inside the container.**
  `node:24-alpine` does not ship `curl`, so `exec -T web curl -f …` failed
  regardless of application health. Run health checks from the host, or use
  `wget -qO-` inside (#583).

- **`package-lock.json` declares `libc` again on every native Linux package that has one.**
  Production is `node:24-alpine` (musl) and `libc` is the only field separating
  `@img/sharp-linux-x64` from `@img/sharp-linuxmusl-x64` — both are otherwise
  just `os: linux, cpu: x64`. Without it a musl install resolves **both**
  variants: measured, `node_modules` went 2.4 GB → 2.0 GB once the field was
  restored, with `sharp-linux-x64`, `sharp-libvips-linux-x64`,
  `swc-linux-x64-gnu` and `oxide-linux-x64-gnu` no longer landing in a musl
  image. Nothing errored, which is why it survived a release. The cause is
  **npm below 11.11.0**, not macOS as previously documented: `@npmcli/arborist`
  omitted `libc` from its serialised field list until 9.4.0, so every write
  deleted the key on every platform, while dependabot's newer npm kept adding
  it back. Restored from each package's registry manifest at its exact locked
  version — no version moved, nothing added or removed, 303 insertions and zero
  deletions across the 101 packages that carried the field at the time. That
  count tracks the dependency graph, not this fix: at 0.9.0 it is 70, and
  `npm run fix:lockfile-libc -- --check` reports the lockfile complete, with the
  21 remaining Linux packages declaring no `libc` upstream. Check the state, not
  the number. Forks on 0.8.0 or later inherit the fault and should take this
  merge (#571).
- **The capability admin form no longer degrades a stored tool schema when you
  edit it.** The visual builder holds four fields per parameter — name, type,
  description, required — and rebuilt each parameter from those alone, so
  saving deleted every keyword it had no slot for. Editing one description
  stripped `minimum`/`maximum` from the parameter beside it, and `integer` was
  silently widened to `number`, letting a model send `1.5` where a whole number
  was required. Merely *opening* a seeded capability and pressing Save was
  enough. A compile now merges over the stored spec: the builder owns type,
  description and required-ness, and everything else is carried through. A
  deliberate type change still drops the stored keywords, which is the one case
  where losing them is correct. Not previously reachable through the UI — the
  client slug rule rejected every seeded capability's underscore slug and
  blocked the save — so this ships as a fix alongside the change that removed
  that accidental brake (#509).
- **A capability rename now pins its MCP tool name instead of moving it.**
  `tools/list` advertises `customName ?? functionDefinition.name` and
  `tools/call` resolves an incoming call by whatever was advertised — so
  forcing the name to equal the slug would have renamed the published tool,
  and an external client calling the old name would get `Unknown tool`. Every
  capability created through the admin UI before this release diverged by
  default (`search-web` slug, `search_web` function name), so an ordinary save
  — reword a description, change a rate limit — was enough to break someone
  else's integration, silently and from a form that never mentions MCP.
  A write that displaces the function name now copies the old one into
  `customName` first, in the same transaction, so the external contract stays
  where it was while the internal invariant is repaired. Rows that already set
  `customName` are untouched, and a displaced name that could not legally live
  in `customName` (`^[a-z][a-z0-9_]*$`) is not written — that rename proceeds
  and is logged, because writing it would fail validation the next time
  anyone edited the MCP row (#509).

- **Vercel builds no longer fail with `ENOENT: .next/next-server.js.nft.json`.**
  `next.config.js` set `output: 'standalone'` unconditionally, for Docker
  self-hosting. From Next 16.3.0, Turbopack stops emitting
  `next-server.js.nft.json` when a deployment adapter drives the build
  ([vercel/next.js#93684](https://github.com/vercel/next.js/pull/93684)) — but
  standalone output reads that file, so the two together break the build at
  `onBuildComplete`. `output` is now `undefined` when `VERCEL` is set; Vercel
  never used standalone, and Docker is unaffected. Forks that hardcode
  `output: 'standalone'` back will hit this on Vercel while Docker keeps
  working, and the local build will not reproduce it — with no adapter present,
  Next still generates the file. See
  [`.context/deployment/platforms/vercel.md`](.context/deployment/platforms/vercel.md).

## [0.8.1] — 2026-08-06

> **Alpha release.** Eleventh tagged Sunrise release. **PATCH bump** — one
> dependency fix, no public-surface change, no migration. Forks can take this
> with a plain `git merge v0.8.1`.
>
> **Take this if you are on 0.8.0.** The v0.8.0 lockfile hoists a `ws` version
> inside a high-severity advisory, so a fork that merged 0.8.0 is running the
> vulnerable copy whether or not anything told it so.
>
> **Most forks will not have been warned.** `dependency-review` is diff-based:
> once the vulnerable version sits on `main`, no later PR "introduces" it and
> the job stays green — upstream and downstream alike. A fork only sees an
> alert if its own `main` had already patched `ws` independently, because then
> the sync merge reads as a *downgrade*. That is the inverted case — the forks
> that get blocked are the ones that had already fixed themselves, while the
> forks still carrying the vulnerability sync silently. Do not read a green
> sync PR as evidence you are unaffected; check the hoisted `ws` version in
> your lockfile.
>
> **If you worked around it with an `overrides` entry**, drop it when you take
> this release. Forcing `ws` above the old `~8.20.1` pins was never in-range
> for the two packages that declared them; the transitive bump below is, so
> the override is no longer buying anything and is actively masking the
> resolution.

### Security

- **`ws` lifted out of GHSA-96hv-2xvq-fx4p** — memory-exhaustion DoS from tiny
  fragments and data chunks, high severity, affected `>=8.0.0 <=8.20.1`. The
  vulnerable copy was held in place by two transitive packages reached via
  `react-email` → `socket.io`, whose `~8.20.1` tilde pins excluded the patched
  line. Refreshing just those two — `engine.io` 6.6.8 → 6.6.9 and
  `socket.io-adapter` 2.5.7 → 2.5.8, both of which widened to `~8.21.0`
  specifically to pick up patched `ws` — lets `ws` hoist to `8.21.2` on its
  own, and every consumer (`jsdom`, `openai`, `happy-dom`, and the two above)
  is satisfied natively. Lockfile-only: no `overrides` entry, no
  `package.json` change, and no direct dependency moved (#538).

## [0.8.0] — 2026-08-04

> **Alpha release.** Tenth tagged Sunrise release. **MINOR bump** — a large
> batch: an issue burn-down and a security sweep on top of new fork-facing
> surface.
>
> **Security.** An email change now requires approval at the **old** address,
> the current password, and revokes the account's other sessions (#489) —
> _breaking for API callers_, since `PATCH /api/v1/users/me` no longer moves the
> address in-request. Chat dispatch refuses tool names outside the agent's
> advertised set (#476); `sanitizeUrl()` closes a control-character scheme
> bypass (#437); JSON API responses carry `Cache-Control: private, no-cache`
> (#487); and schedule- and inbound-triggered runs are written system-owned, so
> erasing the operator who configured a trigger no longer destroys third
> parties' inbound conversations (#502 — **ships migration
> `20260801090000_system_owned_inbound_runs`**, which backfills inbound history).
> That is one of **two migrations** in this release; the other,
> `20260730140000_add_message_role_createdAt_index`, is the index the embedding
> backfill's anti-join needed (#442).
>
> **Added.** The subject-access (GDPR Art. 15) export seam, matching erasure
> (#467); `SIGNUP_MODE` to run a fork invite-only (#463); the authenticated-nav
> and post-authentication landing seams (#473); private objects end-to-end in
> storage, with a signed read route and a private root on the local provider
> (#490); fork-owned seams at user creation (#464), for recurring app work
> (#469), and for third-party frame hosts (#450); agent-opened chat turns and
> caller message metadata (#474, #475); `apiClient.put()` (#495);
> `validatePathParam()` (#435); `slugify()` (#451); and a configurable
> dev-server port.
>
> **Changed.** `HookEventType` and the email-kind registry open to fork-owned
> values (#465, #468) — the first is _breaking_ for an exhaustive `switch` with
> an `assertNever` default, deliberately. `prisma/schema/app.prisma` is now
> genuinely fork-reserved and ships empty, its three platform models moved to
> `platform.prisma` with no migration and no client change (#429). An idle
> maintenance tick now does zero database work (#442).

### Security

- **Changing an account's email now requires approval at the old address, the
  current password, and revokes other sessions.** ([#489]) `PATCH
  /api/v1/users/me` wrote the new address straight in and mailed verification to
  it, with no re-authentication and no signal to the address being replaced — so
  a single compromised session converted into permanent account takeover: the
  address moved, the link went to the attacker, and `autoSignInAfterVerification`
  minted them an independent session. A session expires; control of the address
  does not.

  The endpoint now delegates to better-auth's `changeEmail` with
  `sendChangeEmailConfirmation`, which writes nothing until the address
  **currently** on the account approves — so a stolen session can request a
  change but not finish one. On top of that, `currentPassword` is required
  (OAuth-only accounts are exempt, having none), and the user's other sessions
  are revoked when the change lands.

  **Breaking for API callers:** an email change no longer takes effect in the
  request. A success response carries the *old* `email` plus
  `emailChangeRequested: true`, and the address moves only after approval at the
  old address and verification at the new one. Sending `email` without
  `currentPassword` is now a 400 on password accounts.

  New public surface: `changeEmailApproval` in the email registry (overridable
  in `lib/app/emails.ts`), `revokeUserSessions` (`lib/auth/sessions.ts`), and
  `parseEmailChangeToken` (`lib/auth/change-email.ts`) — the last is required
  reading before touching `sendVerificationEmail` or `afterEmailVerification`,
  since better-auth routes email changes through both with no discriminator of
  its own.

- **The chat handler now refuses tool names outside the agent's advertised
  set.** Dispatch previously took the tool name straight off the model's emitted
  call, while the dispatcher synthesizes a default-ALLOW binding when no
  `AiAgentCapability` row exists — so a capability an agent was never granted
  would execute, unrestricted. Reachable via prompt injection, or via a
  conversation resumed across a capability being revoked (the model's own
  earlier calls sit in history and invite imitation). ([#476])

- **`sanitizeUrl()` no longer passes control-character-obfuscated schemes.**
  `java<TAB>script:`, `java<LF>script:`, `javascript<TAB>:` and a leading C0
  control all bypassed the check, because it ran on `trim()` (leading/trailing
  whitespace only) while browsers strip tab/newline/CR from anywhere in a URL
  before parsing the scheme. The replacement character class also covers the
  non-ASCII whitespace `trim()` used to remove (NBSP, BOM, U+2028, the U+2000
  block, ideographic space), so the guard is nowhere narrower than the one it
  replaced — those are not browser-executable, but leaving them out would have
  been a silent narrowing. Only the inspected copy is normalised — the URL
  returned to callers is unchanged. ([#437])

- **`PATCH /api/v1/users/me` clears `emailVerified` when the address changes**
  and re-sends verification. Previously an account that verified one address
  could become a *verified* holder of any unregistered address in one request,
  turning `user.email` from "an address this person controls" into "any unused
  string they typed" — a privilege-escalation primitive for invitation
  redemption and domain allowlists keyed on the address. ([#466])

- **An API key can no longer change the account's email address** (#466,
  found reviewing that fix). `withAuth` accepts an API key of **any** scope, and
  keys are self-service — so a `chat`-scoped key handed to a third-party
  integration could have moved the account to an attacker's address, and the new
  verification mail would have delivered them a working token. With
  `autoSignInAfterVerification` enabled that token mints a real session, turning
  a read-ish scope into full account takeover. `PATCH /api/v1/users/me` now
  returns 403 on the email path for key-authenticated callers, via the new
  `isApiKeySession()` in `lib/auth/api-keys.ts`. Non-identity profile fields are
  unaffected. Re-authentication, old-address notification and session revocation
  remain open — tracked in #489.

- **JSON API responses now carry `Cache-Control: private, no-cache`** (#487).
  Nothing set a cache directive, and a response with a validator (an `ETag`,
  which several routes send) but no freshness information is *heuristically
  cacheable* — RFC 9111 §4.2.2 lets a shared cache store it and invent an expiry.
  Applied in `successResponse`/`errorResponse` and the 304 from
  `checkConditional`, so the 200 and 304 on an endpoint agree. Deliberately
  `no-cache` rather than `no-store`, which would forbid the client copy and
  defeat the conditional-GET path the ETags exist for. It is a default, spread
  before caller headers, so a route serving genuinely public data can override
  it; routes returning a raw `Response` never pass through here.

- **Schedule- and inbound-triggered runs are no longer attributed to the
  operator who configured them.** ([#502]) The inbound route stamped
  `trigger.createdBy`, and the scheduler `schedule.createdBy`, onto the
  conversation and execution rows they created. The data on those rows belongs
  to whoever sent the message — `inputData.trigger` is the adapter payload
  written verbatim (sender phone number, email From/Subject/body, base64
  attachments), and the conversation carries `fromAddress` and the full thread.

  Both `userId` columns are `onDelete: Cascade`, so **erasing one operator
  destroyed every third party's inbound conversation and run routed through any
  trigger they had configured** — `eraseUser()` reported success and the
  correspondence was gone. The same rows matched that operator on `userId`, so
  a subject-access export would have disclosed a stranger's phone number and
  email bodies to them as their own data.

  Those rows are now written system-owned (`userId = null`), which is what
  `.context/privacy/data-erasure.md` always described and what the engine was
  already built for. Migration `20260801090000_system_owned_inbound_runs`
  backfills inbound history; historical *scheduled* runs keep their author,
  because the scheduler set no `triggerSource` before this release and they
  cannot be distinguished from runs an admin started by hand.

  Three behaviour changes follow. New public surface:
  `lib/orchestration/access/execution-access.ts`
  (`adminCanViewExecution`, `executionAccessBasis`, `executionVisibilityWhere`).

  - **Admin visibility.** All 15 execution routes (including the sidebar
    counts and the live-engine dashboard, the latter via
    `getLiveEngineSnapshot`) and the conversation list, detail and search now
    admit rows nobody owns — otherwise every scheduled and inbound run would
    vanish from the UI and a run paused at an approval gate could never be
    cleared. The same widening covers three surfaces that reach execution and
    conversation rows by other routes: the resume path on `POST
    /workflows/:id/execute?resumeFromExecutionId=` (without it an approved
    system-owned run could not be continued and sat in `pending`),
    `GET /observability/dashboard-stats` (which otherwise reported a healthy
    deployment while the live-engine dashboard showed the same runs failing),
    and `POST /evaluations/datasets/:id/capture` (which otherwise 404'd on
    every attempt to capture a scheduled run's output into a dataset).
    `AccessBasis` in `conversation-access.ts` gains a third member, `'system'`,
    which is audit-logged like `'shared'`. Conversation PATCH/DELETE accept
    `'owner'` and `'system'` (still never `'shared'`), so an inbound thread can
    be deleted when the person who sent the messages asks — they have no
    account, so `eraseUser()` cannot reach them. Both mutations write an audit
    row: PATCH logs `conversation.updated` with `metadata.fields` naming what
    changed (not the values, so a renamed `title` doesn't put message content
    in the log).
  - **A resumed run keeps the user context it was created with**, alongside its
    already-pinned `versionId` and persisted `scope` — the execute route passes
    the execution row's `userId`, not the resuming admin's. Otherwise a
    system-owned run's second half would gain a user context its first half
    never had, and `judge_call` would file a stranger's transcript into the
    approving admin's history. For an owner-resume the two are the same value.
  - **`judge_call` cannot run on a scheduled or inbound workflow.** It drives
    `streamChat`, which files the judge transcript into a real account's chat
    history; borrowing the schedule's author would re-create the
    mis-attribution. The step throws `judge_call_requires_user_context`.
  - **Rerun inherits the original's attribution** rather than claiming the run
    for the admin who pressed the button, since `inputData` is copied verbatim.

  `AiWorkflowExecution.triggerSource` is now written as `'schedule'` by the
  scheduler — the value the schema documented and the scheduler never set — so
  a run with no owner still has provenance.

### Added

- **`PORT` and `EMAIL_PORT` are now read from the project's env files, so an app
  can declare the port it binds** — Next's CLI binds `--port` to `PORT` at
  argument-parse time, which happens before it loads any `.env` file. A `PORT=`
  line in `.env.local` was therefore visible to the app and invisible to the
  server hosting it, leaving `-p` on the command line as the only way to move a
  dev server. For anyone running several Sunrise-derived apps side by side —
  reverse-proxying `*.test` hostnames to loopback ports, say — that meant
  remembering which app owned which port, every time.

  `npm run dev`, `npm run start` and `npm run email:dev` now go through
  `scripts/dev-server.mjs`, which reads *only* the port variable out of the env
  files, in Next's own precedence order, and passes it to the child process.
  Resolution runs explicit `-p` flag → real environment variable →
  `.env.<NODE_ENV>.local` → `.env.local` → `.env.<NODE_ENV>` → `.env` → `3000`,
  so every existing way of setting the port keeps working and keeps outranking
  the files. Nothing else about env loading changes, and the port stays
  independent of `NEXT_PUBLIC_APP_URL` / `BETTER_AUTH_URL` — bind loopback,
  advertise the proxied hostname.

  `EMAIL_PORT` does the same for the React Email preview server, which also
  defaults to 3000 and would otherwise collide with an app; it has no env
  binding of its own, so the launcher passes `-p`.

  The launcher is plain `.mjs` with no runtime dependency: `npm start` must
  survive a production install (`npm ci --omit=dev`), which prunes both tsx and
  dotenv. Without dotenv it still starts the server and says it could not read
  the files. Deployed containers are untouched — the Docker image runs the
  standalone server, which reads `process.env.PORT` directly.

  **For forks:** Sunrise now ships a committed `.env.development` setting
  `PORT=3010` — the one env file `.gitignore` deliberately permits, for
  non-secret settings that should travel with the repo. `npm run dev` needs no
  arguments in any clone. **Change the value in your fork:** two Sunrise-derived
  apps that both keep 3010 collide the moment they run together. See
  [`CUSTOMIZATION.md`](./CUSTOMIZATION.md#claiming-your-own-dev-port).

  Deployment is untouched. The production image copies only the standalone
  build, so neither `.env.development` nor `scripts/` reaches it; `ENV PORT=3000`
  is a real environment variable, which outranks any file; Vercel runs
  `next build` and never `npm start`; and `npm start` resolves against
  `.env.production*` / `.env`, never `.env.development`.

- **Server components now call their own API at an address the server can
  actually reach** — `getBaseUrl()` returned `BETTER_AUTH_URL`, so a server
  component rendering a page went *out* to the public hostname and back in.
  Point that hostname at a local reverse proxy terminating TLS with a
  certificate Node does not trust (Herd, Valet, mkcert) and every self-call
  fails with `UNABLE_TO_VERIFY_LEAF_SIGNATURE` — while the browser works
  perfectly, because it trusts the same CA the server doesn't. Pages that catch
  fetch errors then render empty: an admin user list reporting "No users found"
  against a populated database.

  `getBaseUrl()` (`lib/api/server-fetch.ts`) now resolves
  `INTERNAL_API_URL` → `http://127.0.0.1:$PORT` in development when the port is
  known → `BETTER_AUTH_URL`. Production behaviour is unchanged unless
  `INTERNAL_API_URL` is set explicitly, which is there for the same split in
  other environments — a private network where the public hostname resolves
  elsewhere. Beyond correctness, a self-call over loopback skips a round trip
  through the proxy.

  `INTERNAL_API_URL` is validated as a URL in `lib/env.ts`. It must be **this**
  app's own address; anything else would receive cookie-bearing internal
  requests.

  **New `getPublicUrl()`, and a rule for choosing between the two.**
  `getBaseUrl()` had been doing two jobs: addressing the app's own API, and
  building URLs for *other* systems to call — the inbound-webhook endpoint an
  operator pastes into Slack (`app/admin/orchestration/triggers/**`). Those
  answers are no longer the same, so a loopback internal address would have been
  rendered as a webhook URL reachable from nowhere but the developer's machine.
  `getPublicUrl()` returns the public address for anything that leaves the
  server; `getBaseUrl()` stays internal-only. The two trigger pages now use it,
  restoring exactly their previous output.

- **Hot reload now works when the app is served on a hostname rather than
  `localhost`** — Next allows only `localhost` to reach its dev endpoints and
  blocks the rest, so an app behind a local reverse proxy rendered fine but
  never hot-reloaded, logging _"Blocked cross-origin request to Next.js dev
  resource"_. Rather than have every fork hardcode its own hostname,
  `next.config.js` now derives `allowedDevOrigins` from the hostnames already in
  `NEXT_PUBLIC_APP_URL` and `BETTER_AUTH_URL`. Setting those to the proxied
  hostname is enough; the config never needs editing.

  New optional `ALLOWED_DEV_ORIGINS` adds hosts those URLs don't cover (a LAN IP
  for device testing, or a `*.myapp.test` wildcard for subdomain-per-tenant
  development). It is distinct from `ALLOWED_ORIGINS` — that is API CORS in
  every environment, this is hot reload in `next dev`, and Next ignores it in
  production builds.

- **Subject access (GDPR Art. 15) now has a seam, matching erasure** (#467) —
  Sunrise implemented the *erasure* half of GDPR carefully — `eraseUser()`, a
  documented per-table `onDelete` policy, an append-only receipt, a registration
  seam for app-owned cleanup — and had nothing at all for the *access* half.
  Every fork holding personal data wrote it themselves, each one independently
  re-answering the same question: which tables count?

  `exportUserData()` (`lib/privacy/export-user.ts`) assembles one subject's
  record from `SUBJECT_DATA_SOURCES` (`lib/privacy/export-sources.ts`), a
  manifest where every `User`-linked model carries an explicit disposition:
  `export` for the subject's own data, `attribution` for org config they
  authored (id + label + date — `createdBy` is attribution, not ownership, the
  same reasoning erasure uses when it retains the row and nulls the link), or a
  documented exclusion with a written reason. The export's own `meta` echoes all
  three back with row counts, so a subject can see the boundary of what they
  received rather than infer it.

  **The coverage guard is the substance of the change.**
  `tests/unit/lib/privacy/export-sources.test.ts` parses `prisma/schema/*.prisma`
  and fails if a model relating to `User` is missing from the manifest — so
  adding a table without deciding what a data subject receives breaks the build.
  Erasure gets this free: a missing `onDelete` throws `P2003` and breaks loudly.
  Access has no natural loud failure — an export that omits a table looks
  exactly like a complete answer to the person reading it, and neither they nor
  the operator who sent it can tell. Two consequences follow: sources use
  Prisma's `omit` rather than `select`, so a column added tomorrow is exported
  by default instead of silently dropped (what's omitted is credential material
  only — session tokens, password hashes, OAuth tokens, key hashes, HMAC
  secrets); and nothing is best-effort, so a source that throws fails the whole
  export, the deliberate opposite of the erasure path where hook failures are
  swallowed so app trouble can never block a deletion.

  Two sources shipped narrowed, disclosing it via a `scopeNote` in `meta`:
  inbound conversations and inbound-triggered workflow runs were written
  against the operator who configured the channel, not the person who sent the
  message, so matching on `userId` alone would have disclosed a third party's
  phone number and correspondence to the wrong subject. **Both filters were
  removed later in this same release** once [#502] fixed the mis-attribution
  they contained; a source that narrows must still carry a `scopeNote`.

  A second guard,
  `npm run smoke:export`, runs in CI beside the erasure smoke and proves against
  real Postgres what a mocked suite cannot: that every manifest query executes, and
  that a planted session token, password hash, key hash and webhook secret
  appear nowhere in the serialised bundle.

  New public surface: `exportUserData()` and `SubjectNotFoundError`
  (`lib/privacy/export-user.ts`), the `SUBJECT_DATA_SOURCES` / `EXCLUDED_SOURCES`
  manifest (`lib/privacy/export-sources.ts`), the fork seam
  `collectAppSubjectData()` (`lib/app/data-export.ts` — a static function rather
  than a boot-time registry like `erasure-hooks.ts`, because an unregistered
  export collector yields a bundle that looks complete and is not), and two
  endpoints mirroring the erasure pair: `GET /api/v1/users/me/export` (refuses
  API-key sessions — a `chat`-scoped key must not read out an entire account)
  and `GET /api/v1/users/[id]/export` for admins answering a request that
  arrives by email. Both take the `exportLimiter` sub-cap and send
  `Cache-Control: no-store`. Documented in `.context/privacy/data-export.md`.

- **`SIGNUP_MODE`, the seam to run a fork invite-only** (#463) — Sunrise ships a
  complete invitation system whose premise is that access is *granted*, beside an
  email/password signup endpoint that was unconditionally open with no config to
  close it. A fork whose product is invite-gated could only edit a core auth file
  or leave the front door open, which is easy not to notice: the invite flow
  works, the product *looks* gated, and accounts accumulate. `SIGNUP_MODE=invite_only`
  closes `POST /api/auth/sign-up/email` (better-auth `hooks.before`), every other
  un-invited account creation (`userCreateBeforeHook`, default-deny and
  deliberately path-independent — a Google signup arrives via `/callback/:id` and
  an ID-token sign-in via `/sign-in/social`, so an endpoint allowlist leaks
  silently), and the `/signup` page (proxy redirect). Only account *creation* is refused; sign-in,
  password reset and invitation acceptance are unaffected. New
  `lib/auth/signup-mode.ts` exports `isInviteOnly()`, `isFirstHumanBootstrap()`
  and `runInvitedSignup()` — the last being how a server-side path that has
  already validated an invitation exempts itself, since better-auth routes
  `auth.api.*` through the same hook as HTTP requests. `open` remains the default.

- **`lib/app/protected-nav.ts`, the authenticated-nav seam** (#473) — the nav a
  fork's *users* see was a hardcoded array in
  `components/layouts/protected-nav.tsx`, while the nav its *visitors* see had
  had a seam since #347. Set `protectedNavItems` to a `ProtectedNavItem[]` (from
  the new `lib/protected-nav/types.ts`) and it replaces `DEFAULT_PROTECTED_NAV`
  wholesale; `null` keeps the default. Items gain `exact?` (matching the public
  nav) and an optional `icon`, and the platform keeps owning admin filtering and
  active-state, so `adminOnly` works on a fork's own items.

- **`lib/app/auth-landing.ts`, the post-authentication landing seam** (#473) —
  `/dashboard` was hardcoded at a dozen decision sites across twelve files, with
  no config or scaffold, so an app whose product lives elsewhere edited all of them
  and re-resolved them on every upgrade. `appAuthLandingRoute` /
  `appAuthLandingLabel` (both `null` = platform default) resolve once through the
  new `lib/auth-landing/route.ts` (`AUTH_LANDING_ROUTE`, `AUTH_LANDING_LABEL`),
  now consumed by login, OAuth, signup, invite acceptance, email verification,
  the protected layout's brand link, the admin header and sidebar, both error
  pages and `proxy.ts`. The label moves with the route, so the user-visible copy
  on those controls stops saying "Dashboard" once a fork has moved. A route that
  is not root-relative throws at module load rather than becoming an off-site
  redirect via `safeCallbackUrl()`'s unvalidated fallback.

- **`apiClient.put()`** (#495) — the client exposed `get`/`post`/`patch`/`delete`
  and no `put`, so a fork building a genuine whole-resource replacement (a
  sub-resource collection such as tags, members or assignees) had to choose
  between editing `lib/api/client.ts` — a merge conflict on every upgrade — and
  shipping `PATCH` for something that is really a `PUT`. Same signature and same
  `request()` plumbing as `patch`; no behaviour change for existing callers.

- **`StorageCapabilities` on the storage provider interface** (#490) —
  `getStorageCapabilities(provider)` in `lib/storage/providers/types.ts` resolves
  what a backend can actually do (`privateObjects`, `signedUrls`, `download`), so
  callers stop sniffing `provider.name` to find out. The field on `StorageProvider`
  is an optional `Partial<StorageCapabilities>` and an undeclared capability reads
  as **false**: a fork's custom provider keeps compiling across an upgrade and is
  never assumed capable of something it does not implement. Read it through the
  helper, never off the provider directly.

- **`download(key)` on `StorageProvider`** (#490) — an optional, `Buffer`-based
  read path returning the new `StorageObject`. Implemented by S3 and local;
  Vercel Blob declares it unsupported. The interface could previously write and
  delete an object but never read one back, which is what forced a fork keeping
  a user's uploaded file to discard the original bytes after parsing.

- **`GET /api/v1/storage/<key>?token=…`, the signed object read route** (#490) —
  serves a privately stored object, with stateless HMAC tokens from the new
  `lib/storage/access-tokens.ts` (`generateStorageAccessToken`,
  `verifyStorageAccessToken`, `buildStorageAccessUrl`; no table, no migration).
  `LocalProvider.getSignedUrl()` mints them, which is what completes the local
  provider's private-object story. **The token is the only credential and
  grants exactly one key — there is deliberately no session fallback**, because
  storage keys encode no ownership and a bare `withAuth()` would let any
  authenticated user read any private object. Rotating `BETTER_AUTH_SECRET`
  invalidates every outstanding URL. Responses are always
  `application/octet-stream` + `Content-Disposition: attachment`, so
  user-uploaded HTML or SVG can't execute on the app's origin.

- **A private root for the local provider** (#490) — `LocalProviderConfig.privateDir`
  (default `.storage/private`, gitignored) holds anything uploaded with
  `public: false`, outside the tree Next serves. `createLocalProvider()` now
  takes a config argument and `createLocalProviderFromEnv()` reads
  `STORAGE_LOCAL_BASE_DIR` / `STORAGE_LOCAL_BASE_URL` / `STORAGE_LOCAL_PRIVATE_DIR`
  — the zero-argument factory meant `client.ts` could never configure the
  provider at all.

- **`S3_OBJECTS_PRIVATE_BY_DEFAULT`** (#490) — declares that the bucket blocks
  public access, so every object is already private without ACLs. This is the
  AWS-recommended posture and is invisible at the SDK level; setting it is what
  lets `S3Provider` claim `privateObjects` while leaving `S3_USE_ACL=false`.

- **`assertStoredVectorDimensions(subject)`** in
  `lib/orchestration/knowledge/embedding-dimensions.ts` — the stored-vector
  dimension guard, no longer hard-wired to `aiKnowledgeChunk` (#491). `pgvector`
  fixes dimension at the column level, so changing the active embedding model
  without re-embedding breaks every query against a vector table with a cast
  error, after paying for the embedding round trip. The knowledge corpus was
  guarded; a fork adding its own `vector(...)` table — the documented path,
  since the platform KB is a global asset and per-user scoping there is an
  anti-pattern — inherited the failure with none of the protection, and could
  only get it by copying ~40 lines that would then never learn what the original
  learns. The subject is two closures (`groupByDimension`, `exemplarModel`) plus
  a `label` and a `remediation` string, so it carries no Prisma-delegate typing
  and works for a table that is not a Prisma model at all. `search.ts` now binds
  to it; behaviour and error text are unchanged.

- **`capability.refused_not_advertised` hook event, and `warning` SSE frames on
  a refused tool call** (#488). The handler already refused a tool name outside
  the set advertised to the model for that turn, but said nothing: on the
  single-call path no frame was emitted at all, so the turn carried on and the
  UI showed an answer produced without the data the model asked for, with
  nothing anywhere explaining why. Both refusal paths now yield
  `{ type: 'warning', code }` — `tool_not_advertised` or `tool_unavailable` (the
  repeated-failure breaker) — and the not-advertised case additionally emits the
  new hook event, payload `{ conversationId, agentId, agentSlug, userId,
  toolName, advertised }`. Only the not-advertised case is audited: a name
  outside the advertised set is a hallucination or an injected tool call, which
  is a security signal, whereas the breaker is operational and already logged.
  `advertised` carries the tool set the model actually had, so a reviewer can
  see what it invented the name from.

- **`generatedColumnExists(table, column)`** in `lib/db/drift-probes.ts` — a
  drift probe for a column that must be `GENERATED ALWAYS AS (...) STORED`
  (#481). `columnExists` only asks whether a column of that name is present, so
  a migration that dropped the column and recreated it as a plain one of the
  same type passes the check while the column is never populated again. Probe A1
  (`ai_knowledge_chunk.searchVector`) now uses it. That column backs the BM25
  half of hybrid knowledge search, and the half-missing failure is worse than a
  dropped index: a missing index means slow-but-correct, whereas a column that
  stopped being generated means every row written after the migration holds
  NULL — so search silently returns nothing for new content while old content
  still matches, which reads as an ingestion bug. Forks probing their own
  generated columns should prefer it over `columnExists`.

- **`ChatRequest.openingTurn` — a turn the agent opens** (#474). `streamChat`
  required a non-empty `message` and persisted it as a `role:'user'` row before
  calling the model. Right for a support chatbot; wrong for a facilitated product
  whose method is to orient the person first — the app had to send a stage
  direction *as the user*, leaving text in someone's own transcript that they did
  not write, in the model's history for the rest of the conversation, and
  filterable only by exact string match against a list of every trigger string
  ever shipped. With `openingTurn` set, `message` may be omitted: no user row is
  persisted, no `message.created` fires for a user role, and the content reaches
  the model as a `system` message. `message` wins if both are supplied. A turn
  with no `message`, no `openingTurn` and no attachments is rejected — `message`
  becoming optional made the empty turn expressible, so it is now refused
  explicitly. Attachments count as a turn: the embed surface allows an empty
  `message` when files are attached (a photo with no caption), so gating on
  empty text alone would have rejected vision turns its own route already
  accepted.
  `ChatEvent` `start.messageId` is consequently optional; the shared validator in
  `chat-events.ts` already had it optional, so the TS type was stricter than the
  wire contract, and no bundled consumer reads it off `start`.

- **`ChatRequest.messageMetadata` — caller metadata on the message row** (#475).
  `costLogMetadata` lands on `AiCostLog`; there was nothing for the message
  itself, so an app that caused a turn for its own reasons had nowhere to record
  that fact except inside the message text or an `UPDATE` against a core-owned
  table. Stored verbatim under `MessageMetadata.app`, namespaced so it can never
  collide with a platform field including one a future release adds. The handler
  never inspects it. Together with #474 this replaces sentinel-string detection
  with a structural tag.

- **`lib/app/user-created.ts` — a fork-owned seam at user creation** (#464). A
  fork that needed to react to a new account (provision a profile row, seed a
  workspace, start onboarding, push to a CRM) had to add code to
  `userCreateAfterHook` in `lib/auth/config.ts` — a security-sensitive platform
  file, and a merge conflict on every upstream sync. Register hooks with
  `registerUserCreatedHook(key, hook)`; each receives
  `{ userId, email, name, signupMethod, viaInvitation }`, so it can tell an OAuth
  account (address already verified) from an email/password one. Dispatched last
  in the after-hook, so a hook sees the account fully initialised. A hook
  **cannot reject a signup** — it runs after the row exists, and a throw is
  logged and swallowed rather than reporting a completed signup as an error. To
  gate signup itself, see #463. Empty registry = today's behaviour.

- **`lib/app/jobs.ts` — a fork-owned seam for recurring app work** (#469). The
  scheduler ran workflow schedules only, so an app's own periodic job needed
  either a second cron process and deployment target or an edit to `run-tick.ts`.
  Register with `registerAppJob({ name, intervalMs, run })` and the existing
  maintenance tick runs it when due; the return value is folded into the tick's
  completion log line. Two honest limits, documented on the seam: `intervalMs` is
  a **minimum** gap bounded below by the tick interval (60s), and last-run times
  live in process memory — so a multi-instance deployment runs each job about
  once per instance per interval, and a restart re-arms everything. Write jobs to
  be idempotent; a job needing exactly-once cluster-wide semantics needs its own
  lease. A job still running is never started again (per-job in-flight guard), a
  non-positive `intervalMs` is refused at registration rather than silently
  meaning "every tick", and a rejecting job is contained. Empty registry =
  today's behaviour, byte-for-byte.

- **`NavSection.titleNode` — a fork's own brand lockup in an admin nav section
  header** (#448). Optional `ReactNode` on `registerNavSection({ … })`; when set,
  the sidebar renders it in place of the default uppercase `title` label and
  drops the uppercase treatment. `title` stays required — it remains the React
  key, the registry's dedupe key, and the heading's `aria-label`, so a wordmark
  image cannot degrade the accessible name. Converts a two-file platform edit
  (`lib/admin-nav/registry.ts` + `components/admin/admin-sidebar.tsx`) that
  conflicted on every upstream sync into a supported extension point.

- **`lib/app/csp.ts` — a fork-owned seam for third-party iframe hosts** (#450).
  `frame-src` was hardcoded to `'self'` in both policies, so a fork embedding a
  YouTube or Vimeo player had to edit `lib/security/headers.ts` — a
  security-sensitive platform file, and a recurring merge conflict. Export
  origins from `appFrameSrc` and `getCSPConfig()` folds them into the global CSP.
  Only exact `https://` origins are accepted (left-most wildcard and port
  allowed); anything else is dropped and logged at warn at module load, since
  these values are spliced into a response header. Empty in vanilla Sunrise —
  locked by `tests/unit/lib/app/defaults.test.ts`. See
  [`.context/security/overview.md`](./.context/security/overview.md#third-party-iframes--the-frame-src-seam).

- **`ProcessImageOptions.fit` — an aspect-preserving mode for logos and
  banners** (#447). `processImage()` hardcoded a centre-cropped square, which is
  right for avatars (what it was built for) and wrong for every non-square
  upload. `fit: 'inside'` treats `maxWidth` × `maxHeight` as a real bounding box
  and preserves aspect ratio; `fit: 'cover'` (the default) keeps today's
  behaviour exactly, so no existing caller changes. Both modes remain
  shrink-only. See [`.context/storage/overview.md`](./.context/storage/overview.md).

- **`<RouteErrorBoundary>` — one shared body for every route group's
  `error.tsx`** (#434). New `components/errors/route-error-boundary.tsx` holds
  the logging, Sentry reporting, optional session-expiry detection and recovery
  card that the four `app/**/error.tsx` files each carried a near-identical copy
  of; those files are now thin wrappers. A fork adding a route group writes a
  ~10-line wrapper with its own `boundaryName`, `tag` and `fallback` instead of
  a fifth copy. `fallback.navigate: 'reload'` opts into a full document load for
  boundaries where the shell itself may be broken. `app/global-error.tsx` is
  unchanged — it replaces the root layout and renders its own `<html>`/`<body>`.
  See [`.context/ui/components.md`](./.context/ui/components.md).

- **`slugify(value)`** in `lib/utils.ts` — filename/URL-safe slug. Returns the
  bare slug including the empty string (callers apply their own fallback, e.g.
  `slugify(title) || 'report'`); pure and client-safe, so the same helper works
  in a download button and in a server-side filename. ([#451])

- **`validatePathParam(raw, schema, options?)`** in `lib/api/validation.ts` —
  completes the validation family alongside `validateRequestBody` and
  `validateQueryParams`. Throws the same `ValidationError` that `handleAPIError`
  maps to a 400. Sixteen `[id]` routes drop their hand-rolled copies. ([#435])

- **`CAPABILITY_BINDING_MODE`** env var (`permissive` | `strict`, default
  `permissive` — unchanged behaviour). `strict` makes a missing
  `AiAgentCapability` row DENY instead of synthesizing a default-allow binding.
  Opt-in because it retroactively revokes capabilities agents relied on
  implicitly, including `mcp-system`. ([#476])

- **`DATABASE_POOL_MAX`** — optional cap on pg connections per process, default
  `10` (unchanged behaviour). Serverless deploys set `1` behind a transaction
  pooler; every warm instance holds its own pool, so the default exhausts a
  small Postgres under load. The pool also sets 10s idle and connection
  timeouts, so exhaustion now fails fast instead of hanging until the platform
  kills the request. ([#445])

- **Workflow schedules show their last run time**, alongside the existing next
  run. `AiWorkflowSchedule.lastRunAt` was already on the wire.

[#436]: https://github.com/human-centric-engineering/sunrise/issues/436
[#456]: https://github.com/human-centric-engineering/sunrise/issues/456
[#461]: https://github.com/human-centric-engineering/sunrise/issues/461

- **`framework:*` is now a reserved script namespace, and CI runs
  `framework:ci-checks`** (#483). CUSTOMIZATION.md §7 reserved `app:*` for the
  leaf-fork tier but left a framework-tier fork (one sitting between Sunrise and
  its own forks) with nowhere to put a script — while `scripts/smoke/README.md`
  actively told it to add to Sunrise-owned `smoke:*`. Both are corrected, and
  `scripts/app/` + `scripts/framework/` are now documented as tier-owned
  directories. The `lint` job calls `framework:ci-checks --if-present`, mirroring
  the existing `app:ci-checks` seam, so the reservation is real rather than a
  promise.

### Changed

- **`upload_to_storage` refuses a private-upload binding the provider cannot
  honour** (#490). A binding with `public: false` or `signedUrlTtlSeconds` now
  fails with `private_objects_not_supported` — before any upload — when the
  configured provider does not declare `privateObjects`. **This is a runtime
  break worth planning for:** an agent binding with `signedUrlTtlSeconds` on S3
  with ACLs off previously uploaded a *public* object and returned a signed URL
  to it, which looked like it worked. Set `S3_OBJECTS_PRIVATE_BY_DEFAULT=true`
  (or `S3_USE_ACL=true`) to restore it. `VercelBlobProvider.upload()` likewise
  throws on `public: false` rather than storing the file publicly — that
  provider has no private storage under any configuration.

- **`getOrchestrationSettings()` reads before it writes, and caches for 30s**
  (#442). It was an unconditional `upsert` — a write, taking a row lock, on every
  call, including several per maintenance tick — for a row that is created once
  in the lifetime of an install. It now does a `findUnique` and only upserts when
  the row is absent (still an upsert there, so two instances booting at once
  can't race the unique constraint on `slug`), behind a 30s TTL cache modelled on
  `settings-resolver.ts`. The new `invalidateOrchestrationSettingsCache()` is
  called from the settings PATCH route, so a save is visible immediately.

- **`useHealthCheck` pauses polling while the tab is hidden** (#442). It ran two
  bare `setInterval`s, so a forgotten admin tab issued `GET /api/health` — and
  therefore `SELECT 1` — every 30 seconds indefinitely, enough on its own to keep
  a scale-to-zero database awake. It now runs on `useAutoRefresh`, which already
  pauses on `document.hidden` and handles being hidden at mount. **Two semantic
  shifts for callers:** `isPolling` now means "polling is enabled" rather than "a
  timer is armed", so it stays `true` across a visibility pause; and
  `startPolling()` refreshes immediately instead of waiting out an interval.
  `autoStart: false` still fetches once on mount.

- **Deployment guidance for scale-to-zero databases** (#442).
  `scheduling.md` prescribed `* * * * *` with no note about what that costs on a
  Postgres that autosuspends when idle — a fork following the documented path
  inherited a database that was never allowed to sleep, and a bill to match. The
  recommended cadence is unchanged (the idle gate makes those ticks free), but
  the trade is now stated, with a `*/5` recipe for cutting serverless
  invocations and the price named plainly: a workflow schedule can only be as
  punctual as the cron that drives it. `resilience.md` also now records that
  `tickRunning` is per-instance, so the overlap guarantee does not hold on
  serverless.

- **The maintenance tick can now skip entirely, doing zero database work**
  (#442). Per-task intervals cut how much a tick does; they cannot make it do
  nothing, and nothing is what a scale-to-zero Postgres (Neon, Aurora Serverless
  v2) needs before it will autosuspend — one query a minute defeats a 5-minute
  timer exactly as well as twenty do. A sweep that finds nothing now arms an
  **idle gate**, and subsequent ticks return `200 { skipped: true, reason:
  'idle', resumesAt }` before any Prisma call. Skipping is bounded three ways:
  the gate never skips past known future work (the next `nextRunAt`, via the new
  `getNextScheduleRunAt()`, and the shortest registered app-job interval, via the
  new `getAppJobsMinIntervalMs()`); it re-verifies against the database at least
  every `MAINTENANCE_IDLE_MAX_SKIP_MS` (**new env var**, default 30 min, `0`
  disables the gate); and request paths that create tick-owned work — a delivery
  retry, a created or edited schedule, a queued evaluation run, an execution
  enqueued by a webhook or inbound trigger — call the new `noteMaintenanceWork()`
  to disarm it immediately. It refuses to arm unless the sweep proved there was
  nothing to do: a task that found something, a task that failed, a fired
  schedule, an errored sweep, or a failed horizon probe all leave it disarmed.
  State is per-process, so a restart always sweeps and multi-instance forks
  should lower the cap. **New:** `POST …/maintenance/tick?force=1` sweeps
  regardless (it does not bypass the overlap guard), and the skip response now
  carries `reason` — previously the only skip was the overlap guard and the
  reason string was fixed.

- **Maintenance-tick background tasks now run on per-task minimum intervals**
  (#442). All eight ran on every tick, so at the documented 60s cadence the
  retention sweep — whose windows are measured in days — ran 1,440 times a day
  and the embedding backfill full-scanned the message table just as often. Each
  task now declares the shortest gap at which it can still find work:
  `webhookRetries`, `hookRetries` and `evaluationRuns` stay on every tick
  (sub-minute backoff, one time-slice per tick); `orphanSweep` and
  `pendingExecutionRecovery` 2 min; `zombieReaper` 5 min; `embeddingBackfill`
  15 min; `retention` 1 hour. The table lives in
  `lib/orchestration/maintenance/platform-jobs.ts` and
  `BACKGROUND_TASK_NAMES` is now derived from it, so the route's published
  `backgroundTasks` list cannot drift from what actually runs. **Two visible
  effects:** a task held back by its interval reports the string `'skipped'`
  under its own key in the `Maintenance tick background tasks completed` log
  line (rather than its usual result object), so a log-based dashboard reading
  e.g. `retention.deleted` will see `'skipped'` on most ticks; and a task still
  running from an earlier tick is no longer started a second time when the
  liveness watchdog releases the overlap guard. Intervals are start-to-start and
  held in process memory — persisting them would cost a database round-trip per
  task per tick, which is the cost this change exists to remove. Every throttled
  task is idempotent, so on a multi-instance deployment the failure mode is
  "runs more often than intended", never "misses work".

- **`runStructuredCompletion`'s non-persistence is now contractual** (#472). The
  module writes nothing — no database client imported, no row created, no prompt
  or completion logged — but that was only *incidentally* true. Its docstring
  promised layering neutrality ("no evaluation coupling, no Next.js imports"),
  which says nothing about writes, while a downstream fork's user-facing privacy
  claim (calendar-event titles categorised into aggregate buckets, only the
  totals stored) depended on the stronger property. Adding prompt logging for
  debugging or completion persistence for eval replay would have been consistent
  with everything the file said about itself and would have broken that claim
  without touching the fork's code. The guarantee is now stated explicitly and
  enforced by `structured-completion-no-persistence.test.ts`, which fails on a
  database/storage import or a `prisma.*` call. Cost metadata (token counts, USD)
  is still returned to callers and is outside the guarantee — aggregate counts
  carry no prompt content. Persisting here in future is a breaking change to a
  documented guarantee: opt-in flag defaulting to off, CHANGELOG entry, and a
  deliberate test update rather than a deletion.

- **BREAKING: `HookEventType` is open to fork-owned events** (#465).
  `HOOK_EVENT_TYPES` was a closed list, so a fork could neither emit its own
  domain event through the hook registry nor subscribe a webhook to one — it had
  to add entries to a platform array, conflicting on every sync and risking a
  collision with a name a future release takes. `HookEventType` is now
  `CoreHookEventType | \`app.${string}\` | \`framework.${string}\``, matching
  the reserved tiers in CUSTOMIZATION.md, and the admin hook routes accept the
  wider set so a fork can subscribe through the same API. **Forks:** an
  exhaustive `switch` over `HookEventType` with an `assertNever` default now
  fails to compile. That is the intended failure — a compile-time prompt to
  decide what your code does with an event it doesn't know, instead of a silent
  runtime fall-through. The core enum is kept as one arm of the Zod union rather
  than replaced with `z.string()`, because that schema also validates
  `AiEventHookDelivery.payload` read back from the database.
  A namespaced union rather than a registration seam, deliberately: these schemas
  are built at module load, before any `initApp()` runs, and #462 showed boot
  order across module realms isn't guaranteed under Turbopack.
  `WEBHOOK_EVENT_TYPES` stays **closed** and is now documented as such — a hook's
  only action type *is* a webhook, so the hook registry already gives a fork the
  whole path, and those values are rendered straight into `<select>` options and
  cross-referenced against `WIRED_WEBHOOK_EVENT_TYPES`, where a fork-namespaced
  value would have no label and no wired-ness answer.

- **A fork can now ADD an email kind, not just override one** (#468).
  `EmailPropsMap` is an `interface`, so declaration merging already worked in
  principle — but `defaultTemplates` was a total mapped type over `EmailKind`,
  which made every fork-added kind a compile error in a platform file the fork
  can't edit without a conflict. It is now `Partial`, and `resolveEmailTemplate`
  throws naming the kind when there is neither an override nor a default. Throwing
  rather than rendering `undefined` is deliberate: a blank email is far harder to
  diagnose than a failed send. The interface now documents the `declare module`
  recipe and recommends namespacing keys `app.` / `framework.`. No runtime change
  for the four platform kinds.

- **`prisma/schema/app.prisma` is now genuinely fork-reserved and ships empty**
  (#429). It shipped three platform models — `ContactSubmission`, `FeatureFlag`,
  `AuthBootstrap` — while the fork-facing docs described it as the place for a
  fork's own models, "clearly separate from the platform's". The three model
  definitions move verbatim into the existing `prisma/schema/platform.prisma`.
  Because the schema is multi-file, moving a model block between files changes
  no table and produces **no migration** — the models, their `@@map` names, and
  the generated client are unchanged. This makes the leaf tier symmetric with
  the framework tier's `prisma/schema/framework-*.prisma`. Forks that already
  added models to `app.prisma` need no action.

- **Error-boundary log message is now `'Route error boundary triggered'` for all
  four route groups** (#434), replacing the four per-group messages
  (`'Root error boundary triggered'`, `'Admin route error boundary triggered'`,
  …). The boundary is still identified by the structured `boundaryName` field,
  which is what log queries should key on. `app/global-error.tsx` keeps its own
  `'Global error boundary triggered'` message.

- **CI heap ceiling is now the `CI_NODE_HEAP_MB` repo variable** (default
  `5120`, unchanged). Forks whose lint job dies with exit 134 raise it in repo
  settings instead of editing `ci.yml`, so the fix survives an upstream sync.
  ([#452])

- **`tests/unit/lib/app/defaults.test.ts` is table-driven.** Filling a
  `lib/app/*` seam is expected to fail one row; pin the new value rather than
  deleting the row. Coverage also rose from 9 seams to 14. ([#480])

- **Vitest `testTimeout` raised to 30s** (from 10s) for forks with heavier
  component and integration tests. ([#454])

- **`streamChat` batches its three pre-token reads** (context, user memories,
  capability definitions) into one `Promise.all`, cutting the delay before the
  first token from three serial database round trips to one. No behavioural
  change. ([#449])

[#444]: https://github.com/human-centric-engineering/sunrise/issues/444
[#445]: https://github.com/human-centric-engineering/sunrise/issues/445
[#446]: https://github.com/human-centric-engineering/sunrise/issues/446
[#449]: https://github.com/human-centric-engineering/sunrise/issues/449

- **`CostSummaryModelRow` carries `provider`.** `GET /costs/summary`'s `byModel[]`
  rows are now `{ model, provider, monthSpend }`, grouped by both columns of
  `AiCostLog`. Consumers resolving a spend row to a catalogue entry must key on
  `provider::modelId` — `components/admin/orchestration/costs/model-index.ts`
  (`buildModelIndex` / `lookupModel`) is the shared helper. ([#436])

- **The Azure `gpt-4o` seed row ships inactive.** It shares a model id with the
  OpenAI row; an unconfigured example provider shouldn't compete for that id.
  Applied on create only, so a re-seed never deactivates a row an operator
  turned on. ([#436])

### Fixed

- **`upload(file, { public: false })` is no longer silently ignored** (#490). The
  option was accepted by every provider and honoured by roughly one: S3 dropped
  it unless `S3_USE_ACL=true`, Vercel Blob dropped it always, and the local
  provider wrote the file into `public/uploads/` where Next serves it statically
  to anyone who can guess the key. A fork storing a user's document rather than a
  public avatar got private storage, a public CDN URL, or a world-readable file
  with no way to tell which apart from sniffing `provider.name`. Each provider
  now declares what it can do, S3 warns once per process when it cannot enforce
  the request, and Vercel Blob refuses outright.

- **Local storage deletes now sweep the private root as well as the public one**
  (#490). `delete()` and `deletePrefix()` only ever touched `baseDir`. With the
  private root added, that would have made `eraseUser()` — which clears a user's
  blobs via `deleteByPrefix('avatars/<userId>/')` — a partial delete, leaving
  private files on disk after erasure. Both roots are swept, and a failure in
  either is reported rather than masked by the other's success.

- **The retention sweep reads the settings row once instead of eight times**
  (#442). `resolveRetentionDays()` fetched the same singleton row per prune, so
  one sweep spent eight round-trips retrieving six columns — 1,440 times a day at
  the documented tick cadence, and all of it wasted on a default install where
  every window is `null` and every prune no-ops. `enforceRetentionPolicies()` now
  calls the new `loadRetentionWindows()` once and passes each window down. The
  individual `pruneX()` functions are unchanged for direct callers, but their
  first parameter widens to `number | null | undefined`: `undefined` still means
  "resolve it yourself", an explicit `null` now means "skip". The coherence
  warning reads from the same loaded windows rather than issuing its own query.

- **The MCP config cache no longer collides with the maintenance-tick interval**
  (#442). `CACHE_TTL_MS` was 60s — exactly the tick cadence — so the retention
  sweep's `getMcpServerConfig()` call was a coin-flip between a hit and a miss,
  and the miss path is an `upsert`, i.e. a write taking a row lock, roughly every
  other tick. Raised to 5 minutes; invalidation on admin mutation was already
  explicit, so nothing goes stale that wasn't already.

- **The embedding backfill's anti-join has an index to use** (#442). It filters
  `AiMessage` on `role` and orders by `createdAt`, but the table was indexed on
  `role` alone, so proving the backlog empty meant a scan plus a sort that grew
  with the table — every tick, forever. Adds `@@index([role, createdAt])` and
  drops the now leading-column-redundant `@@index([role])`. **Migration:**
  `20260730140000_add_message_role_createdat_index`.

- **Tab titles and legal-page metadata now route through the `BRAND` seam**
  (#432). `SETTINGS_TAB_TITLES` and `KNOWLEDGE_TAB_TITLES` hardcoded `"Sunrise"`,
  and `useUrlTabs` writes them straight to `document.title` — so a fork with
  `NEXT_PUBLIC_APP_NAME` set still showed "Sunrise" in the browser tab on
  `/settings` and the admin knowledge base, overriding correct layout metadata.
  The static metadata on `app/(public)/{privacy,terms,contact}` had the same
  hardcode. All now interpolate `BRAND.name`. `about/` is deliberately left
  alone — its copy describes the template itself and is fork-replaced body copy.

- **The protected error boundary's "Session Expired" card now actually renders
  when a session expires.** The session check tested `authClient.getSession()`
  for truthiness, but better-auth always resolves that call to a
  `{ data, error }` envelope — never `null` — so the condition never fired and
  the sign-in prompt only appeared when the request itself threw. The check now
  destructures `{ data: session }`, matching the other call sites in the repo.
  Pre-existing on `main` (`app/(protected)/error.tsx`), carried into the shared
  boundary by this release's refactor and fixed there.

- **Route-group error boundaries no longer double-log and double-report on
  session expiry** (#433). The logging effect included `isSessionExpired` in its
  dependency array while also setting it, so a session-expiry error re-ran the
  effect and produced two `logger.error` lines and two Sentry events. The shared
  boundary reports once per error (deps `[error]`) and drops `isSessionExpired`
  from the Sentry `extra` — it was always `false` at report time anyway.

- **`next/font/google` and `next/font/local` now resolve under Vitest.** Font
  loaders run at module scope, so a fork adding brand typography previously saw
  every test importing that layout fail at import time. Loader names are derived
  from Next's own declarations, so no fork edits a platform test file. ([#455])

- **Secret scanning keeps `--results=verified,unknown`** and ships a
  fixture/docs path allowlist instead, so forks do not have to trade away the
  unverifiable-secret class to stop false positives on example DSNs. ([#453])

[#435]: https://github.com/human-centric-engineering/sunrise/issues/435
[#451]: https://github.com/human-centric-engineering/sunrise/issues/451
[#452]: https://github.com/human-centric-engineering/sunrise/issues/452
[#453]: https://github.com/human-centric-engineering/sunrise/issues/453
[#454]: https://github.com/human-centric-engineering/sunrise/issues/454
[#455]: https://github.com/human-centric-engineering/sunrise/issues/455
[#480]: https://github.com/human-centric-engineering/sunrise/issues/480

- **MCP tool dispatch warms the capability registry.** A process that had only
  served MCP — no chat or workflow request yet — had an empty in-memory
  registry, so every MCP tool call failed with `Unknown capability`, built-ins
  included, while `tools/list` still listed them. ([#457])

- **Boot-registered context contributors and capability handlers survive to
  request time.** Both registries are now backed by `globalThis`, as the Prisma
  client already was. Under Next 16 + Turbopack `instrumentation.ts` runs in a
  separate module graph from route handlers, so a framework tier registering at
  boot silently vanished on the request path. ([#462])

[#437]: https://github.com/human-centric-engineering/sunrise/issues/437
[#457]: https://github.com/human-centric-engineering/sunrise/issues/457
[#462]: https://github.com/human-centric-engineering/sunrise/issues/462
[#466]: https://github.com/human-centric-engineering/sunrise/issues/466
[#476]: https://github.com/human-centric-engineering/sunrise/issues/476
[#489]: https://github.com/human-centric-engineering/sunrise/issues/489
[#502]: https://github.com/human-centric-engineering/sunrise/issues/502

- **`LlmOptions.timeoutMs` and `signal` reach the provider SDKs.** Both were
  documented but dropped, so a call that needed longer than the client default
  died at the default with no indication the option had been ignored. All four
  adapter paths (`chat` and `chatStream` on Anthropic and OpenAI-compatible)
  now forward them; setting neither leaves the provider default in charge.
  ([#444])

- **PDF parsing survives serverless file tracing.** The pdfjs worker is
  registered on `globalThis` from a literal import specifier, so it ships in the
  function bundle — previously every PDF upload on Vercel failed with "Setting
  up fake worker failed", while working locally. ([#446])

- **`chatStreamEventSchema` models `budget_exceeded_per_turn`.** The variant was
  missing, so `parseChatStreamEvent` returned null and consumers dropped the
  frame — and on the tool-loop-abort path it is the last frame sent, leaving an
  empty assistant turn with no explanation. ([#461])

- **Per-model cost rows no longer borrow another provider's label.** Spend served
  by OpenAI's `gpt-4o` could render as `microsoft` / "GPT-4o (Azure)". ([#436])

- **`costLogRetentionDays` below `executionRetentionDays` is rejected** at all
  three write paths (settings form, Zod schema, PATCH route against the persisted
  row). Cost logs must outlive the executions that reference them or the
  drill-down empties out under a retained execution. Installs already in that
  state get a warning per retention sweep. ([#456])

- **`prisma/schema/orchestration-agents.prisma` is formatted per the pinned
  Prisma, and CI now enforces it** (#482). `model AiAgent`'s attribute column was
  one short of what `prisma format` produces, so every fork's first `prisma format`
  dirtied a core file it never edited. Prettier doesn't touch `.prisma`, so
  `format:check` couldn't see the drift; the `lint` job now runs `prisma format`
  and fails on a non-empty diff. Whitespace only — no schema or client change.

## [0.7.0] — 2026-07-09

> **Alpha release.** Ninth tagged Sunrise release. **MINOR bump** — adds new
> public surface: seven fork-facing seams and primitives requested by Daybreak
> under the fork-first pattern, all additive and inert in vanilla Sunrise until
> a fork opts in. Two chat guard seams — **`registerGuardFloorContributor`**
> (raise an inline input/output/citation guard to a per-turn minimum; raise-only)
> and its post-detection sibling **`registerGuardEventContributor`**
> (fire-and-forget observation of a guard firing). Context + conversation —
> **per-user `buildContext`** (`ContextRequest { userId? }` threaded to
> contributors + a user-partitioned cache) and **`findResumableConversation`**
> (resume a surface's conversation by its `(contextType, contextId)` tuple).
> Capability + chat carriers — **`CapabilityContext.customConfig` + `isEnabled`**
> surfaced from the resolved binding, and a bounded **consumer chat `scope` map**
> on the public route. Plus **`runStructuredCompletion` relocated** to a neutral
> `lib/orchestration/llm/` home with an open `phase` tag. No breaking changes.

### Added

- **Chat guard-event seam — a fork can OBSERVE an inline guard firing
  (post-detection) and react** (#414). New `registerGuardEventContributor(key,
  contributor)` (exported from `@/lib/orchestration/chat`, with types
  `GuardEventContext` / `GuardEvent` / `GuardEventContributor`). When an inline
  guard (input / output / citation) flags, the handler calls `emitGuardEvent`
  **fire-and-forget** to contributors keyed on the turn's `(contextType,
  contextId, agentId, userId, conversationId)` with `{ guard, outcome }`, so a
  fork can notify / log / escalate without editing the guard sites. Fire-and-forget
  — it never delays or breaks the turn (contributors run on a microtask; a
  throwing/rejecting contributor is swallowed), it fires before the `block`
  short-circuit so a block is still observed, and an empty registry is inert.
  Observation only — it cannot change detection or the guard's action (use the
  guard-floor seam for that). Fork-owned scaffold
  `lib/app/guard-event-contributors.ts`. The post-detection sibling of the
  guard-floor seam (#413).
- **Chat guard-floor seam — a fork can RAISE an inline guard to a minimum for a
  turn** (#413). New `registerGuardFloorContributor(key, contributor)` (exported
  from `@/lib/orchestration/chat`, with types `GuardKind` / `GuardMode` /
  `GuardFloors` / `GuardFloorRequest` / `GuardFloorContributor`). A contributor
  keyed on the turn's `(contextType, contextId, agentId)` returns a per-guard
  **minimum** mode for the three inline guards (input / output / citation), and
  the handler raises each guard to the strictest registered floor. **A floor
  only ever RAISES a guard, never lowers it** (`none` < `log_only` <
  `warn_and_continue` < `block`); an empty registry leaves guard-mode resolution
  byte-for-byte unchanged, and a throwing contributor is skipped. Fork-owned
  scaffold `lib/app/guard-floor-contributors.ts` (`initAppGuardFloorContributors()`).
- **`CapabilityContext` now carries the resolved binding's `customConfig` +
  `isEnabled`** (#411). The dispatcher populates `context.customConfig`
  (`AiAgentCapability.customConfig`, normalised to an object or `null`) and
  `context.isEnabled` from the per-agent binding it already resolves at step 4,
  so a capability can read its own per-binding config inside `execute()` without
  re-querying `AiAgentCapability`. Both are set on a shallow copy (the caller's
  context object is untouched) and stay opaque carriers alongside `scope` — core
  sets `customConfig` but reads no keys, so consumers must still validate it
  (e.g. Zod). `AgentCapabilityBinding` gains a matching `customConfig` field.
  Inert for existing capabilities (they may adopt it to drop their own lookup);
  no behaviour change.
- **Consumer chat request accepts an opaque `scope` map** (#415).
  `consumerChatRequestSchema` (`POST /api/v1/chat/stream`) now takes an optional
  `scope: Record<string, string>`, threaded verbatim into every capability
  dispatch for the turn as `CapabilityContext.scope` — the same carrier the
  internal chat handler already threads. Inert in vanilla Sunrise (no built-in
  reads it); a fork can surface-scope a consumer conversation without shadowing
  the route. Because it arrives on an untrusted end-user request it is bounded
  (≤ 32 entries, keys ≤ 100 chars, values ≤ 500 chars), and a fork reading it
  for access decisions must re-validate against the user's entitlements — a
  consumer-supplied scope is a hint, not an authorization grant.
- **`findResumableConversation` — resume a surface's conversation by its context
  tuple** (#416). New helper (exported from `@/lib/orchestration/chat`, with type
  `ResumableConversationQuery`) that resolves a user's most-recent-active
  conversation for a `(userId, agentId, contextType, contextId)` surface, ordered
  by `updatedAt` desc, or `null` if none. Core already **binds** that tuple onto a
  conversation at creation and **injects** entity context for it (`buildContext`)
  but had no resume-by-tuple path — a "surface" (a stable place a user returns to)
  had to re-derive the query. The lookup is always scoped to `userId` + `agentId`
  + `isActive`, so centralising it also removes the risk a hand-rolled copy omits
  `userId` (a cross-user leak). Deciding *when* to resume stays the caller's job
  (the handler never resumes by tuple on its own); the existing
  `@@index([contextType, contextId])` supports it — no migration. Inert in vanilla
  Sunrise (no core surface calls it).

### Changed

- **Context builder threads per-request `userId` + partitions its cache by
  user** (#412). `buildContext` and `invalidateContext` take an optional third
  argument — a generic `ContextRequest { userId? }` (new exported type) — passed
  through to each `ContextContributor` (its loader signature widens to
  `(id, request) => Promise<string>`), and the 60 s result cache now keys on
  `(type, id, userId)` instead of `(type, id)`. Lets a fork return **per-user**
  prompt context without risking a cross-user cache leak. An empty/absent
  `userId` collapses to a single shared partition — byte-for-byte the previous
  behaviour — and a loader that ignores the new arg (`(id) => …`) stays valid.
  The streaming handler passes the turn's `userId` at all three call sites.
- **LLM structured-completion runner relocated to a neutral home** (#410). Moved
  `runStructuredCompletion` (with `StructuredCompletionOptions` /
  `StructuredCompletionResult`) out of
  `lib/orchestration/evaluations/parse-structured.ts` into
  `lib/orchestration/llm/structured-completion.ts` — it is a general LLM utility
  with no evaluation coupling, so a non-evaluation caller no longer imports
  through an eval-shaped path. The `phase` option widens from the closed
  `'summary' | 'scoring'` union to an open `string`, letting a caller tag its own
  span/cost phase (e.g. `'slot-extraction'`). No behaviour change: the OTEL
  attributes (`gen_ai.operation.name`, `sunrise.evaluation.phase`) and the
  omitted-`phase` default (`'evaluation'`) are unchanged. The `tryParseJson` /
  `stripCodeFence` JSON parse helpers remain in `parse-structured.ts` (every
  caller is an evaluation grader).

## [0.6.0] — 2026-07-06

> **Alpha release.** Eighth tagged Sunrise release. **MINOR bump** — adds new
> public surface, all fork-facing seams that stay inert in vanilla Sunrise: the
> capability `register()` **slug override + pre-execute `guard`**
> (`CapabilityRegisterOptions` / `CapabilityGuard` / `CapabilityGuardDecision`;
> guard runs as dispatch step 4a, fail-closed), the **knowledge
> access-contributor** seam (`registerAgentAccessContributor` — a fork widens a
> restricted agent's document set live), the reserved **`/framework` namespace
> tier** + generic `initApp()` boot seam (`lib/app/bootstrap.ts`), the fork-owned
> **ESLint config + `app:ci-checks`** seams, MCP **`tools/list` agent scoping**
> (with the `callMcpTool()` caller-object signature change), and
> `send_notification` **`to` interpolation**. Plus fixes: workflow
> `{{trigger.*}}` template resolution, the admin MCP key-hash audit leak
> (Security), and spurious `updatedAt` audit-diff noise across nine admin routes.
> Both new dispatcher/knowledge seams are byte-for-byte inert until a fork opts
> in.

### Security

- **Admin MCP API-key audit no longer records the key hash.** The
  `PATCH /api/v1/admin/orchestration/mcp/keys/:id` handler diffed a full-row
  `existing` against a narrower `select`-ed `updated`, so `computeChanges`
  recorded every column present only on `existing` — including `keyHash` (the
  SHA-256 of the key), which `SECRET_PATTERN` did not redact — as a spurious
  `→ undefined` change on **every** PATCH, writing the hash into
  `AiAdminAuditLog.changes`. Both rows are now fetched through the same
  projection (which omits `keyHash`/`scopedAgentId`/`createdBy`), and
  `SECRET_PATTERN` additionally redacts `key`/`token` digest fields (`keyHash`,
  `tokenHash`) as defense in depth — without over-redacting non-secret digests
  like `fileHash`/`contentHash`. The hash is not the key and the log is
  admin-only, so impact is low — but a credential-derived value no longer sits
  in the audit table. (#388)

### Added

- **Capability `register` options — `slug` override + pre-execute `guard`.**
  `capabilityDispatcher.register(capability, options?)` and
  `registerAppCapability(capability, options?)` now accept an optional
  `{ slug?, guard? }` (new exported types `CapabilityRegisterOptions`,
  `CapabilityGuard`, `CapabilityGuardDecision`). `slug` overrides the in-memory
  handler key so a fork can mount one capability class under a namespaced slug;
  `guard` is an async-capable predicate run as dispatch **step 4a** (after the
  per-agent binding, before the rate limiter) that reads the generic
  `CapabilityContext.scope` and returns `{ allow, reason? }` — `{ allow: false }`
  (or a throw) denies with the new `capability_guard_denied` code, failing
  **closed**. Together they let a fork mount and scope-gate a capability
  **without wrapping it** — a wrapper would have defeated `register()`'s
  PII-redaction own-property check, so both options keep that guard inspecting
  the real subclass. Hard contract: an override `slug` must map to an **active
  `AiCapability` row** or dispatch dies at `capability_inactive` before the
  handler/guard runs. Both fields are opt-in; core attaches no guards and uses
  no slug overrides, so vanilla behaviour is byte-for-byte unchanged. (#398)
- **`lib/app/knowledge-access-contributors.ts` — fork-owned knowledge
  access-contributor seam.** A new `lib/app/**` seam mirroring
  `registerContextContributor`: a fork registers
  `registerAgentAccessContributor(key, (agentId) => Promise<{ documentIds?, tagIds? }>)`
  to **widen a restricted agent's searchable document set** from a relationship
  it owns (module membership, team ACL, per-tenant grant), composed **live** by
  `resolveAgentDocumentAccess()` instead of materialising derived grants onto the
  per-agent pivot (which has no provenance column, making copy-down
  clobber-or-leak). Contributors run only in the `restricted` branch (a `full`
  agent is never touched) and can only **widen**; contributed `tagIds` expand to
  their documents like a tag grant; a contributor that throws is logged and
  ignored; an empty registry is byte-for-byte the previous behaviour. When the
  data a contributor reads changes, the subsystem calls the existing
  `invalidateAgentAccess(agentId)`. (#403)
- **`lib/app/eslint.config.mjs` + `app:ci-checks` — fork-owned ESLint & CI
  seams.** A fork can now add its own ESLint import-boundary rules and CI checks
  without editing platform-owned files (which would conflict on every
  `git merge vX.Y.Z`). The root `eslint.config.mjs` imports and spreads the
  reserved `lib/app/eslint.config.mjs` (ships `export default []`) as its **last**
  argument, so fork blocks land after core and win for their own `files`; the
  seam header documents the load-bearing spread order and the flat-config
  `no-restricted-imports` **replace-not-merge** footgun (restate the `@/`-alias
  ban per glob). The CI `lint` job runs `npm run app:ci-checks --if-present`, so
  a fork adds an `app:ci-checks` script to `package.json` with **no `ci.yml`
  edit** (no-op in vanilla Sunrise). Both default to inert. (#382)
- **`lib/app/bootstrap.ts` — fork-owned server boot seam (`initApp`).** A new
  `lib/app/**` seam: `instrumentation.ts` `register()` calls the reserved,
  empty-by-default `initApp()` once per server process for one-time startup work
  (warm a cache, start a worker, boot a framework tier). It runs in **every**
  environment (placed above the dev-only maintenance-ticker guards) and is
  isolated in a try/catch, so a fork's boot failure is logged but never crashes
  instrumentation or stops the dev ticker arming. Core imports only
  `@/lib/app/bootstrap`; a fork imports its own tier **dynamically** from there
  (a static `@/lib/framework` specifier breaks `next build` in vanilla Sunrise).
  Also **reserves a second fork-namespace tier, `/framework`**, for
  framework-layer forks that sit between Sunrise and their own leaf forks
  (`lib/framework/`, `.context/framework/`, `prisma/schema/framework-*.prisma`,
  the `framework_` table prefix) — Sunrise core never creates files or tables
  there, generalising #371's `/app` (leaf) reservation to two tiers. Default
  (empty `initApp`) is unchanged behaviour. (#385)
- **`lib/app/protected-routes.ts` — fork-owned protected-route registry.** A new
  `lib/app/**` seam: a fork lists extra authenticated route prefixes in
  `appProtectedRoutes` (ships empty) and the proxy **merges** them with the core
  prefixes (`/dashboard`, `/settings`, `/profile`) for the edge redirect-to-login,
  instead of editing the `proxy.ts` literal. Append semantics (core prefixes always
  stay protected); malformed entries not starting with `/` (e.g. an empty string
  that would match every path) are dropped. This is only the "is-logged-in-at-all"
  edge gate — per-resource authorisation stays in the `withAuth`/`withAdminAuth`
  guards. Default (empty list) is unchanged behaviour.
- **Payload-derived inbound scope — `NormalisedTriggerPayload.scope`.** An inbound
  adapter's `normalise()` may now return an optional `scope` (a flat string→string
  map) computed from the verified request body, letting an event-triggered run be
  scoped by what the caller sent (e.g. a fork's GitHub adapter mapping a
  `pull_request` repo to `{ projectId }`). The inbound route runs the
  adapter-returned value through the shared `resolvePersistedScope` validate-on-read
  guard (adapters aren't trusted to return well-formed data — malformed drops to
  unscoped) and shallow-merges it **under** the static `AiWorkflowTrigger.scope`,
  so the operator's config wins on key conflicts. Core's built-in adapters leave it undefined; derivation is
  fork-specific. Completes the `CapabilityContext.scope` trigger-entry population
  (the static half shipped alongside).
- **`AiWorkflowSchedule.scope` + `AiWorkflowTrigger.scope` (nullable JSON) —
  trigger-entry scope population.** Scheduled and inbound-triggered workflow runs
  can now carry a static application-level `scope` (a flat string→string map),
  stamped onto the created `AiWorkflowExecution.scope` so capabilities inside the
  run enforce it. A schedule/trigger's `scope` is settable as opaque JSON via the
  admin schedule/trigger create + PATCH endpoints (clearing uses the
  `Prisma.DbNull` sentinel); the admin `POST /workflows/:id/execute` +
  `execute-stream` routes accept an optional `scope` for a manual run. Persisted
  values are validated on read via a new shared helper `resolvePersistedScope`
  (`lib/orchestration/scope.ts`) — a malformed row is dropped to unscoped (never
  wedges a run) — which also now backs the engine resume path. The generic
  webhook trigger is deliberately left unscoped: scoped event triggers use the
  inbound-adapter seam. Core names no keys; `NULL`/unset is unchanged behaviour.
  The second populator of the `CapabilityContext.scope` carrier (after the MCP
  key); payload-derived (dynamic) scope for inbound adapters is tracked
  separately.
- **`McpApiKey.scope` (nullable JSON) — per-key scope population.** An MCP API
  key may now carry an optional application-level `scope` (a flat string→string
  map, distinct from the coarse protocol `scopes` array). It is validated on read
  (`mcpKeyScopeSchema`) and folded into `CapabilityContext.scope` for every
  `tools/call` made with the key (the dormant `callMcpTool` param from the MCP
  `tools/call` work is now populated), so an external MCP caller's tool calls are
  automatically scoped without passing scope on each call. Settable as opaque JSON
  via the admin key create/PATCH endpoints (clearing uses the `Prisma.DbNull`
  sentinel); a malformed stored value is dropped at auth (key treated as unscoped)
  rather than failing authentication. Core names no keys; `NULL`/unset is
  unchanged behaviour. First populator of the `CapabilityContext.scope` carrier;
  workflow trigger entry points are tracked separately.
- **`AiWorkflowExecution.scope` (nullable JSON) + workflow `tool_call` scope
  threading.** Completes the `CapabilityContext.scope` seam (0.5.0) on the
  workflow path. A run started via `OrchestrationEngine.execute` may now carry
  an optional `scope` (`ExecuteOptions.scope`); it is persisted on the execution
  row so it survives crash-resume (the resume path reads it back, validated by
  `workflowScopeSchema`, and rethreads it into the rebuilt `ExecutionContext`),
  and every capability dispatch forwards it — the `tool_call` executor and the
  `agent_call` tool-use loop (so `orchestrator` delegations are scoped too).
  Core names
  no keys and no built-in capability reads it; `NULL`/unset leaves behaviour
  unchanged. With the MCP `tools/call` path (above), `scope` now reaches
  capability `execute()` on all three dispatch paths (chat, MCP, workflow).
  The execution **rerun** endpoint inherits the original run's `scope`
  (alongside its inputData / budget / version), and the `run_workflow`
  capability inherits the parent run's `scope` into a sub-workflow — so
  a capability at any workflow depth sees the run's scope.

### Changed

- **MCP `tools/list` is scoped to the key's agent (list/call parity).** When an
  MCP API key is bound to an agent (`scopedAgentId`), `tools/list` now hides
  capabilities **explicitly disabled** for that agent (an `AiAgentCapability`
  row with `isEnabled = false`) — so a scoped key can no longer *discover* a
  tool it would then be refused on *call* (since #380, `tools/call` dispatches
  under the scoped agent). Scoping stays **default-allow**: capabilities with no
  binding row remain listed and callable; only explicit disables are honoured.
  Unscoped keys see the full global list, unchanged. The shared
  `capability_disabled_for_agent` dispatcher error message no longer embeds the
  internal agent cuid (it's surfaced verbatim to MCP clients); the id stays in
  server logs only. (#381)
- **`send_notification` step interpolates the `to` recipient.** The email
  recipient(s) are now run through the same `{{…}}` interpolation as `subject`
  and `bodyTemplate`, and the **resolved** value is validated as an email at
  runtime (a template resolving to a non-email fails the step non-retriably with
  `INVALID_RECIPIENT`). A literal `to` is still validated as an email when the
  step config is parsed at execution start (`INVALID_CONFIG` on a mistyped
  literal) and behaves identically. This lets a per-user scheduled workflow
  template the recipient (`to: '{{input.userEmail}}'`) with the built-in step
  instead of a bespoke `sendEmail` capability. The exported
  `sendNotificationConfigSchema` relaxes `to` accordingly: a plain string with no
  template token is still validated as an email; a `{{…}}` template is accepted
  and validated on resolution.
- **`callMcpTool()` signature** — the third parameter changed from
  `userId: string | null` to a caller object
  `{ userId: string | null; scopedAgentId?: string | null; scope?: Record<string, string> }`.
  This lets an MCP tool call run under the API key's scoped agent and carry the
  optional per-dispatch `scope` carrier (`CapabilityContext.scope`, added in
  0.5.0) through to `execute()`. Direct callers passing a bare `userId` must
  wrap it as `{ userId }`.

### Fixed

- **Workflow template namespace `{{trigger.*}}` did not resolve.** The engine's
  `interpolatePrompt` had no `trigger.` branch, so a documented, widely-used token
  like `{{trigger.conversationId}}` / `{{trigger.text}}` (the default config for
  inbound-triggered `chat_turn` steps, and what the step's own error messages tell
  you to use) silently expanded to the empty string — an inbound-triggered
  `chat_turn` would fail with `missing_conversation_id` / `missing_message` on
  every real run. `{{trigger.<dotted.path>}}` now reads an inbound run's data —
  the verified adapter payload (`inputData.trigger`) with a fallback to the
  resolved envelope (`inputData.triggerMeta`), so `{{trigger.text}}` reads the
  payload and `{{trigger.conversationId}}` the envelope where the resolved id
  actually lives. It also works inside `{{#if …}}` conditionals. The bug was
  masked because the `chat_turn` unit + inbound integration suites **mocked**
  `interpolatePrompt` with a stub that faked `trigger.` support (and fabricated a
  `trigger.conversationId` shape production never emits); both now exercise the
  real interpolator against the real inbound shape. Also corrected the workflow-builder editors'
  help text (`{{steps.<stepId>.output}}` → `{{<stepId>.output}}`; there is no
  `steps.` prefix) and stopped the builder's `send_notification` check from
  false-flagging a valid array-shaped `to` as "needs recipients".
- **MCP `tools/call` ignored the API key's `scopedAgentId`.** Tool calls always
  ran under the shared `mcp-system` agent, so cost/budget attribution and
  knowledge-base grant resolution (`resolveAgentDocumentAccess`) did not honour a
  scoped key — inconsistent with the `resources/read` path, which already
  resolved via `scopedAgentId`. `tools/call` now resolves the executing agent
  from the key's `scopedAgentId` when set, falling back to `mcp-system` for
  unscoped keys (unchanged behaviour for keys with no scoped agent).
- **Admin config-update audit diffs no longer record a spurious `updatedAt`
  change.** Nine admin orchestration PATCH routes (`settings`, `mcp/settings`,
  `triggers/:id`, `providers/:id`, `workflows/:id`, `knowledge/tags/:id`,
  `hooks/:id`, `webhooks/:id`, `agent-profiles/:id`) diffed the pre-update row
  against the post-update row without ignoring Prisma's `@updatedAt` column,
  which bumps on every `update()` — so `AiAdminAuditLog.changes` recorded a
  timestamp `from`/`to` on **every** edit, drowning the real field changes. All
  nine now pass `ignoreKeys: ['updatedAt', 'createdAt']` to `computeChanges`,
  matching the `agents/:id` route that already did. Signal-quality only — no data
  exposure. (#396)

## [0.5.0] — 2026-07-01

> **Alpha release.** Seventh tagged Sunrise release. **MINOR bump** — adds new
> public surface: two generic core seams a downstream framework layer needs, both
> inert in vanilla Sunrise. The per-dispatch **scope carrier**
> (`CapabilityContext.scope`, threaded verbatim from a new `ChatRequest.scope`;
> core names no keys and no built-in capability reads it) lets a consumer make a
> capability refuse to run outside its intended scope. The **context-contributor
> registry** (`registerContextContributor()` + the fork-owned empty scaffold
> `lib/app/context-contributors.ts` → `initAppContextContributors()`, a new named
> seam in [`VERSIONING.md`](./VERSIONING.md#covered)) lets a fork inject its own
> `LOCKED CONTEXT` block per turn without editing the core `buildContext` switch —
> with fork loader and one-time-init errors caught so they never fail a chat turn.
> Both were added so a fork can attach per-dispatch scope and pluggable
> prompt-context loaders without patching platform code. Ships in `0.x` per
> [`VERSIONING.md`](./VERSIONING.md#0x-alpha-semantics--loose-by-design) — forks
> adopting this release should expect real merge work between any two `0.x`
> releases.

### Added

- **`CapabilityContext.scope?: Record<string, string>`** — an optional, free-form
  scope map the dispatcher's caller can populate; the dispatcher threads it
  verbatim into `execute()`. Generic by design: core names no keys and no
  built-in capability reads it. The chat handler threads it from a new
  `ChatRequest.scope`. Lets a downstream consumer make a capability refuse to run
  outside its intended scope. Inert (`undefined`) when unused. (#372)
- **`registerContextContributor(type, loader)`** (exported from
  `@/lib/orchestration/chat`) — registers a prompt-context loader for a new
  `buildContext` `contextType`, so a fork can inject its own `LOCKED CONTEXT`
  block per turn without editing the core switch. Built-in cases take precedence;
  the 60 s per-`(type, id)` cache and invalidation behaviour are preserved. A
  contributor (or the fork's one-time init) that throws is caught and degraded
  so a loader error never fails the chat turn; the errored-contributor
  placeholder alone is returned uncached, so a transient loader failure
  self-heals on the next turn. Auto-wired once via the new fork-owned empty
  scaffold
  `lib/app/context-contributors.ts` → `initAppContextContributors()` (mirrors
  `lib/app/capabilities.ts`). (#372)

## [0.4.1] — 2026-07-01

> **Alpha release.** Sixth tagged Sunrise release. **PATCH bump** — no change to
> the covered public surface (see [`VERSIONING.md`](./VERSIONING.md#covered)):
> one backward-compatible enhancement to an uncovered `lib/db/` helper plus
> routine dependency and CI maintenance. Cut as a clean forking point. Ships in
> `0.x` per [`VERSIONING.md`](./VERSIONING.md#0x-alpha-semantics--loose-by-design).

### Changed

- `executeTransaction()` (`lib/db/utils.ts`) now accepts an optional second
  argument forwarding Prisma's interactive-transaction options
  (`timeout`, `maxWait`, `isolationLevel`) to `prisma.$transaction`. Fully
  backward-compatible — existing callers keep Prisma's defaults (5000 ms
  timeout / 2000 ms maxWait). Lets forks raise the ceiling for genuinely heavy
  callbacks (e.g. bulk imports over remote/pooled Postgres) without patching the
  core utility. [#368]

## [0.4.0] — 2026-06-30

> **Alpha release.** Fifth tagged Sunrise release. **MINOR bump** — adds new
> public surface: the per-surface theming seam (`data-surface` + the fork-owned
> `classifySurface` / `DEFAULT_SURFACE` policy in `lib/app/surface.ts`,
> `<SurfaceSync>`, and the empty `app/brand-theme.css`), the agent field registry
> (`AGENT_FIELDS` + the `AgentFieldDescriptor` type and selectors, with the
> fork-owned `lib/app/agent-fields.ts` seam), the knowledge-document
> cross-environment export key (`AiKnowledgeDocument.slug` + the bundle/backup
> `knowledgeDocumentSlugs` grant round-trip), point-in-time agent versioning with
> system-agent restore, and the legal-name brand seam (`BRAND.legalName` /
> `NEXT_PUBLIC_LEGAL_NAME`) — plus fixes to backup import on a fresh target and the
> email-subject branding. Ships in `0.x` per
> [`VERSIONING.md`](./VERSIONING.md#0x-alpha-semantics--loose-by-design) — forks
> adopting this release should expect real merge work between any two `0.x`
> releases. Note: existing pre-`0.x` agent version rows are reinterpreted under
> the new point-in-time model (see the Changed entry).

### Added

- **Legal-name brand seam (`BRAND.legalName` / `NEXT_PUBLIC_LEGAL_NAME`).** The
  public footer copyright now attributes to a fork's legal entity rather than its
  product name. `lib/brand.ts` gains `legalName`, defaulting to
  `NEXT_PUBLIC_LEGAL_NAME` → `NEXT_PUBLIC_APP_NAME` → `"Sunrise"`, so a fork that
  only renames the app is byte-for-byte unchanged; set `NEXT_PUBLIC_LEGAL_NAME`
  (registered in `lib/env.ts`) when the copyright holder differs from the product
  (e.g. product "ConQuest" © "All Too Human Ltd"). Deliberately broader than
  "copyright holder" so it can later drive other legal surfaces (Terms/Privacy
  boilerplate, email footers). See `CUSTOMIZATION.md` §2. (#363)

- **Per-surface theming seam (`data-surface`) + fork-owned `app/brand-theme.css`.**
  A fork can now repaint one rendering surface (e.g. its consumer-facing pages)
  with its own palette/typography while leaving others (e.g. `/admin`) on the
  Sunrise defaults — without editing `app/globals.css` or any platform layout.
  `proxy.ts` classifies each request via the fork-owned `classifySurface(pathname)`
  policy seam (`lib/app/surface.ts`, exporting the `Surface` type) and forwards an
  `x-surface` request header; the root layout renders `<html data-surface>`; the
  new `<SurfaceSync>` client component (`components/surface-sync.tsx`) keeps that
  attribute correct across App Router navigation. The fork's per-surface CSS-variable
  overrides live in `app/brand-theme.css`, which **ships empty** — vanilla Sunrise
  is visually unchanged until a fork fills it. Documented (including the six
  design constraints — `<html>`-level marker for portals, the client re-sync, the
  subtree pin, the two dark-mode selector forms, the `:has()` backdrop, and
  unlayered overrides) in
  [`.context/ui/surface-theming.md`](.context/ui/surface-theming.md).
- **Agent field registry + fork-owned `lib/app/agent-fields.ts` seam.** A single
  declarative descriptor per `AiAgent` config field
  (`lib/orchestration/agents/agent-field-registry.ts`, exporting `AGENT_FIELDS`,
  the `AgentFieldDescriptor` type, and the `versionedFieldNames` /
  `snapshotFieldNames` / `fieldLabels` / `fieldToTab` / `fieldOrder` selectors)
  replaces the ~15 disconnected hand-maintained field lists that previously had
  to be kept in lockstep. The scalar set is exhaustiveness-checked against
  Prisma's generated `AiAgentScalarFieldEnum`, so adding a column without a
  descriptor is a compile error rather than a silent runtime gap. Forks add
  their own agent fields in the empty fork-owned scaffold `lib/app/agent-fields.ts`
  (`appAgentFields`) without editing a platform list. The registry is the source
  of truth (derived) for the versioning, snapshot, diff, restore, PATCH, and
  clone surfaces; parity tests keep the create/update validation schemas and the
  export bundle / full-backup schemas in lockstep with it, so adding a field to
  one without the other is a loud test failure. Documented in
  [`.context/orchestration/agent-fields.md`](.context/orchestration/agent-fields.md).
- **`AiKnowledgeDocument.slug` — stable cross-environment export key** (`@unique`,
  added by migration `20260629120000_add_knowledge_document_slug` with a
  deterministic backfill). Mirrors `KnowledgeTag.slug`: the slug is
  `slugify(name) + '-' + first8(fileHash)` (helper
  `lib/orchestration/knowledge/document-slug.ts` — `buildDocumentSlugBase`,
  `generateUniqueDocumentSlug`), so the same document keys identically in any
  environment. This is the prerequisite that lets **agent→document grants
  round-trip** through export/import and backup/restore (#338). `slugify` is now
  exported from `lib/orchestration/knowledge/chunker.ts`. Documented in
  [`.context/orchestration/knowledge.md`](.context/orchestration/knowledge.md).
- **Newly-exported validation surfaces** (`lib/validations/orchestration.ts`):
  `createAgentObjectSchema` / `updateAgentObjectSchema` (the agent create/PATCH
  field shapes without their cross-field refinement, so other call sites — e.g.
  version restore — can reuse the same per-field validators) and
  `bundledAgentSchema`; plus `agentBackupSchema` from
  `lib/orchestration/backup/schema.ts`. Exported to anchor the registry parity
  tests.

### Changed

- **Agent version snapshots are now point-in-time** (`AiAgentVersion.snapshot`
  holds the config _as of_ that version, the post-save state — previously it held
  the pre-update state). "Restore to vN" now reproduces the agent exactly as it
  was at vN, so version labels match their content and the newest row equals the
  live agent. Every agent now gets an explicit **`v1` ("Initial configuration")**
  at create and clone, a new seed unit (`020-agent-initial-versions`) backfills
  one for pre-existing agents, and the first edit of a legacy agent with no rows
  backfills its pre-edit state as `v1` — so a single later edit is always
  recoverable. New shared helper `lib/orchestration/agents/agent-versioning.ts`
  (`buildAgentSnapshot`, `nextAgentVersionNumber`, `INITIAL_VERSION_SUMMARY`).
  _Existing pre-`0.x` version rows are reinterpreted under the new model; during
  `0.x` alpha this is acceptable (forks expect migration work between releases)._
- **System agents are now version-restorable.** `POST /agents/:id/versions/:versionId/restore`
  no longer returns 403 for `isSystem` agents; it applies the snapshot while
  skipping the read-only fields (`slug`, `systemInstructions`, `isActive`),
  mirroring the PATCH route's guards. (Resolves the open question in #330.)
- **Agent→document grants now round-trip through export/import and backup** (#338).
  The agent bundle (`bundledAgentSchema`) carries a new `knowledgeDocumentSlugs`
  array; `POST /agents/export` emits it and `POST /agents/import` reconnects it by
  `AiKnowledgeDocument.slug`, **failing the whole import** with an actionable
  message when a referenced document is absent (matching the existing
  profile/tag behaviour). The full backup schema bumps to **`schemaVersion: 3`**:
  document grants move from `grantedDocumentHashes` (`fileHash`) to
  `grantedDocumentSlugs` (`slug`); v2 bundles still import (the importer falls back
  to `fileHash` lookup when no slugs are present, and document misses there remain
  warn-skip, consistent with the backup importer's leniency).

### Fixed

- **Backup import to a fresh environment no longer crashes on `knowledgeCategories`.**
  The full-config backup importer's agent CREATE branch spread the parsed agent
  into `prisma.aiAgent.create`, leaking the wire-only `knowledgeCategories` field
  (kept for old-bundle back-compat) whose column was dropped in Phase 6. Prisma
  rejected the unknown argument and rolled back the entire import — exactly the
  primary disaster-recovery / new-environment restore path (the UPDATE/overwrite
  path was unaffected). The field is now stripped before the spread, and a
  regression test exercises the CREATE path against a create that rejects unknown
  arguments (the prior tests mocked it away). (#353)

- **Agent version restore now reconnects knowledge grants and `knowledgeAccessMode`.**
  Restore previously left an agent's tag/document grants and access mode at their
  current values (the grants were captured in the snapshot but never reapplied,
  and `knowledgeAccessMode` was deliberately skipped to avoid pairing it with
  stale grants — see #333). Restore now reapplies the snapshot's grants (dropping
  any tag/document deleted since, so a stale id can't FK-fail the restore) and
  mode together, then invalidates the access-resolver cache so the next chat turn
  sees the restored scope.

- **Email subject lines now honor the `BRAND.name` seam.** Five transactional
  email subjects (contact-form notification, welcome on signup, welcome after
  verification, user invitation, admin webhook test) hardcoded the literal
  `"Sunrise"` while their bodies already used `BRAND.name` — so a fork setting
  `NEXT_PUBLIC_APP_NAME` got branded bodies but stale subjects (and a
  subject/body mismatch on the invitation). All five now interpolate
  `BRAND.name`. Vanilla Sunrise is unchanged (the name defaults to `"Sunrise"`).
- **Full-config backup no longer silently drops agent fields.** The
  backup/restore agent schema, exporter, and importer had drifted from the
  `AiAgent` model and omitted `kind`, `reasoningEffort`, `persona`, `guardrails`,
  the three inheritance `*Mode` fields, the three attachment toggles, and the two
  runtime-prompt fields — so exporting and re-importing a config reset a `judge`
  agent to `chat` and lost persona/guardrails/toggles. All are now serialized and
  restored (additive, optional-with-default schema fields, so older bundles still
  import unchanged). A registry parity test now fails if any config field is
  missing from the bundle or backup schema.
- **Agent version history no longer silently loses fields.** `persona`,
  `guardrails`, `personaMode`, `voiceMode`, and `guardrailsMode` were treated as
  versioned (editing them logged a "changed" version) but were never written to
  the snapshot, so the change was unrecoverable; `reasoningEffort` and
  `maxCostPerTurnUsd` were captured but invisible in the diff viewer. All are now
  snapshotted, diffed, and restored. Version **restore** likewise applies the
  full versioned field set (previously its hand-maintained apply-list dropped
  persona/guardrails/modes and the knowledge/runtime-prompt fields) and validates
  the stored snapshot against the same per-field rules a PATCH uses.

## [0.3.0] — 2026-06-26

> **Alpha release.** Fourth tagged Sunrise release. **MINOR bump** — adds new
> public surface (the `<BrandMark>` header/footer brand slot, the public-nav /
> footer override seam — `publicNavItems` / `footerNavItems` / `footerLegalItems`
> with the `PublicNavItem` type and `DEFAULT_*` lists — and the email-template
> resolver `resolveEmailTemplate` with the `EmailKind` / `EmailPropsMap` /
> `EmailOverrides` contract) on top of the anonymous-visitor observability seam
> (`visitorId` log context, `getVisitorId()`, the `LogContext.visitorId` /
> `ChatRequest.visitorId` fields, and the `LOG_VISITOR_ID` / `LOG_HTTP_ACCESS`
> env flags). Ships in `0.x` per
> [`VERSIONING.md`](./VERSIONING.md#0x-alpha-semantics--loose-by-design) — forks
> adopting this release should expect real merge work between any two `0.x`
> releases.

### Added

- **Fork-readiness seams — header/footer brand, public nav, and auth emails.**
  Three near-universal fork customizations no longer require editing
  Sunrise-core files in place (which conflicts on every upstream sync); each is
  now a **fork-owned scaffold** the platform auto-resolves against, with a
  platform default. New public surface: the `<BrandMark>` slot
  (`components/brand/brand-mark.tsx`) — the header/footer brand is a render
  concern (image/wordmark/text), so the seam is a component; `AppHeader` renders
  it where it previously hardcoded `'Sunrise'`, and `logoText` becomes an
  optional caller override with no default. The public-nav override
  (`lib/app/public-nav.ts`) exports `publicNavItems` / `footerNavItems` /
  `footerLegalItems` (`PublicNavItem[] | null`, default `null` = platform
  default; a non-null array **replaces** it wholesale), with the shared
  `PublicNavItem` type and `DEFAULT_PUBLIC_NAV` / `DEFAULT_FOOTER_NAV` /
  `DEFAULT_FOOTER_LEGAL` in `lib/public-nav/types.ts`; the footer's **Cookie
  Preferences** consent control is always rendered regardless of the legal
  override. The email resolver (`lib/email/registry.ts`) adds
  `resolveEmailTemplate(kind, props)`, the `EmailKind` union, the typed
  per-kind `EmailPropsMap` props contract, and `EmailOverrides`; forks register
  per-kind overrides in `lib/app/emails.ts` and platform call sites
  (`lib/auth/config.ts`, `app/api/v1/users/invite/route.ts`) resolve through it.
  Changing an email kind's props is a versioned public-surface change. Vanilla
  Sunrise output is unchanged when no override is set. See
  [`CUSTOMIZATION.md`](./CUSTOMIZATION.md) §2 and §4. [#347]
- **Anonymous visitor observability — durable signed `visitorId` in server logs.**
  The proxy now issues a durable, HMAC-signed `sunrise_vid` cookie (HttpOnly,
  SameSite=Lax, Secure in production, 180-day TTL) and folds a `visitorId` into
  the log context alongside `requestId`, so an anonymous visitor's journey
  (page load → contact form → chat) can be correlated across requests for error
  reproduction — where the per-request `requestId` cannot. New public surface:
  the `LogContext.visitorId` field; `getVisitorId()` and the `visitorId` field
  on `getRequestContext()` / `getFullContext()` in `lib/logging/context.ts`; the
  `ChatRequest.visitorId` field threaded through `streamChat()`; the
  `lib/logging/visitor-id.ts` signing module; and two env flags — `LOG_VISITOR_ID`
  (default **on**, set `false` to disable) and `LOG_HTTP_ACCESS` (default **off**,
  opt-in per-request proxy access log). The signing key is derived from
  `BETTER_AUTH_SECRET` via HKDF with domain separation; the cookie is
  tamper-verified and the proxy strips any spoofed inbound `x-visitor-id`
  header. The `visitorId` is pseudonymous and covered by log-retention windows,
  not the `eraseUser()` cascade. See
  [`.context/logging/visitor-tracing.md`](./.context/logging/visitor-tracing.md)
  and [`.context/privacy/visitor-id.md`](./.context/privacy/visitor-id.md). [#341]

## [0.2.0] — 2026-06-25

> **Alpha release.** Third tagged Sunrise release. **MINOR bump** — adds new
> public surface (the `transcribeStream` streaming speech-to-text provider seam
> with the `TranscribeChunk` / `TranscribeAudio` types, optional
> provider-enforced structured output on `runStructuredCompletion`, and the
> `AiAgent.runtimePromptManaged` / `runtimePromptNote` honesty flag) on top of
> the Anthropic structured-output hardening and the agent export/import bundle
> fidelity fix below. Ships in `0.x` per
> [`VERSIONING.md`](./VERSIONING.md#0x-alpha-semantics--loose-by-design) — forks
> adopting this release should expect real merge work between any two `0.x`
> releases.

### Added

- `AiAgent.runtimePromptManaged` (Boolean, default `false`) and
  `AiAgent.runtimePromptNote` (nullable String) — an advisory, behaviour-neutral
  honesty flag for agents dispatched for their provider/model binding only,
  whose system prompt is assembled in application code per call (the capability
  pattern) rather than read from the stored `persona` / `systemInstructions` /
  `guardrails` / `brandVoiceInstructions` fields. When set, the admin agent
  form's Instructions tab shows a non-dismissible callout and re-labels the
  "Effective prompt preview" as **not** what the LLM receives, so an operator
  isn't misled into tuning inert instruction fields. App-populated; round-trips
  through the agent create/GET/PATCH API and is captured in version snapshots.
  The runtime never reads it — no execution-path change. (#304)
- `runStructuredCompletion` (`lib/orchestration/evaluations/parse-structured.ts`)
  accepts optional `responseSchema` / `responseSchemaName` / `responseSchemaStrict`
  on `StructuredCompletionOptions`. When `responseSchema` is supplied it is
  forwarded as a `json_schema` `responseFormat` on both the first attempt and
  the temp-0 retry, so supporting providers enforce the output shape
  (OpenAI-compatible `response_format`; Anthropic forced-tool extraction)
  instead of relying on the prompt's prose alone. Purely additive — callers
  that don't opt in are unchanged, and providers without support ignore the
  field (the `parse` + retry path remains the cross-provider safety net). (#307)
- Streaming speech-to-text provider seam: optional `transcribeStream?()` on the
  `LlmProvider` interface (the streaming analogue of `transcribe()`), a new
  `TranscribeChunk` union (`partial` / `final` / `done` with `audioSeconds`) and
  `TranscribeAudio` type, and a `streamTranscription()` / `batchTranscribeAsStream()`
  helper (`lib/orchestration/llm/transcribe-stream.ts`) that prefers native
  streaming, falls back to adapting a batch `transcribe()` into a single
  `final` + `done` stream, and raises `ProviderError` `not_supported` when the
  provider can transcribe by neither path. Billed by `audioSeconds`, identical
  to the batch path. Platform seam only — the client transport and live
  `MicButton` mic layer remain a follow-up (the transport spike); the batch
  `transcribe()` path is unchanged and stays the default. (#308)

### Fixed

- Anthropic structured-output (forced-tool extraction) robustness on the
  `json_schema` `responseFormat` path: (1) the extraction tool name derived
  from `responseFormat.name` is now slugified + length-capped to satisfy
  Anthropic's `^[a-zA-Z0-9_-]{1,64}$` tool-name rule (a name with spaces or
  over the cap previously 400'd on Anthropic only); (2) a `max_tokens`
  truncation during extraction now raises the actionable `truncated_no_output`
  error instead of degrading into a malformed-JSON parse failure (the partial
  tool input was non-empty content, so the prior empty-output guard missed it);
  (3) a non-object-rooted schema is now rejected with a clear `invalid_schema`
  error rather than being silently coerced to `object` and sent as an
  incoherent `input_schema`. Behaviour change: callers passing a non-object
  root schema to Anthropic now get a local error (previously a provider-side
  failure). (#335)
- Agent export/import bundle now round-trips the full agent configuration.
  Previously the bundle silently dropped many `AiAgent` fields on export/import
  (`kind`, `persona`, `guardrails`, `personaMode`/`voiceMode`/`guardrailsMode`,
  `knowledgeAccessMode`/`knowledgeRetrievalMode`/`knowledgeTriggerKeywords`,
  `enableVoiceInput`/`enableImageInput`/`enableDocumentInput`,
  `runtimePromptManaged`/`runtimePromptNote`) and never wrote `maxCostPerTurnUsd`
  on import. The bundle now also carries the linked **profile** and granted
  **knowledge tags** by slug and re-links them on import; a referenced profile
  or tag missing in the target environment fails the import with an actionable
  message (rather than silently dropping the agent's identity / knowledge
  scoping). Agent→document grants are intentionally still not carried —
  documents lack a stable cross-environment key (tracked in #338). Older bundles
  remain importable (all new fields are optional/defaulted). (#332)

## [0.1.0] — 2026-06-24

> **Alpha release.** Second tagged Sunrise release. **MINOR bump** — adds new
> public surface (the `registerAppDriftProbe` drift-probe seam, the
> `User.accountType` field, and the `NEXT_PUBLIC_APP_NAME` brand seam) on top of
> the auth-bootstrap hardening and the orchestration fixes below. Ships in `0.x`
> per [`VERSIONING.md`](./VERSIONING.md#0x-alpha-semantics--loose-by-design) —
> forks adopting this release should expect real merge work between any two `0.x`
> releases; the strict SemVer contract activates at `1.0.0`.

### Added

- **App-extensible database drift-probe seam — `lib/app/db-drift.ts`** (issue
  #284). A new auto-wired `lib/app/*` seam exporting `registerAppDriftProbes()`,
  so a fork can register its **own** Prisma-unmodelled DB objects (hand-written
  FK constraints, custom indexes, CHECK constraints) and have
  `npm run db:drift-check` (CI + `/pre-pr`) probe them alongside Sunrise's
  A-series — without editing the platform-owned `scripts/db/check-drift.ts`. New
  module `lib/db/drift-probes.ts` exposes the probe primitives (`indexExists`,
  `constraintExists`, `columnExists`) and registry (`registerAppDriftProbe`,
  `getAppDriftProbes`, `mergeDriftProbes`). `constraintExists`'s optional
  definition-substring argument is the documented home for a manual-FK `onDelete`
  policy (assert `ON DELETE CASCADE`/`SET NULL`), which the schema-level
  `onDelete` rule can't see. Registering a duplicate name, or one that shadows an
  A-series probe, throws. See `CUSTOMIZATION.md` §5 and
  `.context/database/prisma-unmodelled-objects.md`.
- **`AccountType` enum + `User.accountType` field** (`HUMAN` | `SERVICE`,
  default `HUMAN`) — a first-class axis, orthogonal to `role`, distinguishing
  real login users from non-login machine/system principals (the seeded
  config-owner). Migration `20260531115829_add_account_type`. New shared
  predicates `humanWhere` / `humanAdminWhere` / `serviceAccountWhere` in
  `lib/auth/account.ts` — the single source of truth every admin
  count/list/guard uses to exclude SERVICE principals.
- **`AuthBootstrap` Prisma model** (`auth_bootstrap` table) — a singleton marker
  recording that the one-time first-user-is-admin bootstrap has completed.
  Migration `20260531100706_add_auth_bootstrap`. New export: `AUTH_BOOTSTRAP_ID`
  from `lib/auth/constants.ts`.
- **`prisma/seeds/019-reconcile-legacy-seed-users.ts`** — one-time, idempotent
  upgrade reconciliation for databases seeded under v0.0.1: erases the legacy
  credential-less `admin@example.com` / `test@example.com` artifacts (preserving
  real users), re-points orphaned config ownership to the SERVICE owner, and
  marks the bootstrap complete on established instances.
- **`NEXT_PUBLIC_APP_NAME` brand seam** (issue #305) — a single optional env var
  renames the app's display name across page-title metadata (root + route-group
  layouts and the auth pages) and the email templates, with no file edits.
  Consumed via the new `lib/brand.ts` (`BRAND.name`), which reads
  `process.env.NEXT_PUBLIC_APP_NAME` directly so it is safe on both server and
  client; registered in `lib/env.ts` and `.env.example`. Defaults to `"Sunrise"`
  — unset leaves every surface byte-for-byte unchanged. Marketing-page body copy
  is intentionally out of scope (a separate content concern); `SUNRISE_VERSION`
  and internal platform identifiers deliberately do not use this seam.
- **Document Clean Up** — interactive knowledge-base preprocessing. Opt in via a checkbox on the document upload form; the doc lands in `status='cleaning'` and opens a chat with the seeded `cleanup-agent`, which can apply deterministic transforms (regex strips, whitespace collapse, dedupe, punctuation normalisation) and LLM-backed rewrites before chunking. Three finalise actions on the cleanup page: Mark cleaned (chunk processedContent), Use original (chunk originalContent), Discard & delete. See [`.context/admin/document-cleanup.md`](./.context/admin/document-cleanup.md).
- **Public surface** — new `AiKnowledgeDocument` fields `originalContent` and `processedContent` (both nullable `Text`, used only by the cleanup flow), new status value `'cleaning'` on the existing CHECK constraint, new `cleanup-agent` seeded `AiAgent`, and eleven new `AiCapability` rows (`strip_lines_matching`, `strip_matches`, `strip_timestamps`, `strip_speaker_labels`, `collapse_whitespace`, `dedupe_lines`, `normalise_punctuation`, `preview_diff`, `estimate_size`, `rewrite_with_llm`, `rewrite_section_with_llm`) bound to the cleanup-agent.
- **API** — `POST /api/v1/admin/orchestration/knowledge/documents/:id/cleanup/finalise` accepting `{ action: 'commit' | 'use-original' | 'delete' }`. Existing `POST /documents` and `POST /documents/:id/confirm` gain an opt-in `runCleanup` formData flag that returns `{ document, redirectTo }` instead of chunking.
- **`KnowledgeDocumentListItem`** — narrowed to `Omit<AiKnowledgeDocument, 'originalContent' | 'processedContent'>` so the documents-list endpoint stays small; the cleanup page reads those fields via the existing per-document GET.
- **Document Clean Up — inline editing** (on top of the chat-driven flow above). Admins can hover any detected section, click the pencil, and edit the body in-place; saves go to `processedContent` and are recorded in revision history alongside agent capability mutations. A doc-level cooperative edit lock coordinates agent and human writers (5-minute TTL, surfaced as a "held by other admin" banner). Every section save carries a SHA-256 fingerprint of the body the editor opened against — server returns 409 with the current body if anything has drifted, and the UI shows Keep mine / Take theirs. Section detection layers Markdown headings → speaker turns → title-case lines → paragraph-runs fallback. See the new "Inline editing" section of [`.context/admin/document-cleanup.md`](./.context/admin/document-cleanup.md).
- **Document Clean Up — revision history**. New `AiKnowledgeDocumentRevision` model: append-only, one row per mutation (capability, human edit, restore, finalise). Cleanup page gains a History drawer listing revisions newest-first with source label + char delta + Restore button. Restore writes a NEW revision (`source: 'restore'`) — never destructive.
- **Document Clean Up — diff-card review for LLM rewrites**. `rewrite_with_llm` and `rewrite_section_with_llm` capabilities now emit a pending change for the admin to Accept or Reject via a side-by-side diff modal, instead of mutating `processedContent` directly. Deterministic capabilities (strips, dedupes, whitespace, punctuation) keep auto-apply. New `AiKnowledgeDocumentPendingChange` model holds the proposed before/after; Accept applies + writes a revision; Reject just deletes the pending row.
- **Document Clean Up — inline refine-with-agent**. Section editor gains a "Refine with agent" button that calls the LLM directly with a user-supplied instruction and emerges as a pending change handled by the same diff modal — unified UX whether the rewrite came from chat or the editor button.
- **Public surface** (inline-editing layer) — new `AiKnowledgeDocument` columns `editLockHolder` (String?) + `editLockAcquiredAt` (DateTime?); new `AiKnowledgeDocumentRevision` and `AiKnowledgeDocumentPendingChange` Prisma models, each with an `actor User? @relation(..., onDelete: SetNull)` on `actorId` (nulled on the actor's account deletion; `AiKnowledgeDocumentPendingChange.actorId` is now nullable to support this) and listed in `SUBJECT_DATA_SOURCES`; new endpoints under `/cleanup/{lock, content, section, section/refine, revisions, revisions/:version/restore, changes/:changeId, changes/:changeId/accept, changes/:changeId/reject}`; `KnowledgeDocumentListItem` further narrowed to omit the two new lock columns. `GET /cleanup/changes/:changeId` returns one pending proposal; the per-document `GET /documents/:id` deliberately does **not** inline `pendingChanges`, because each row carries a full before + after copy of the document text and the cleanup view re-fetches that route after every chat turn, capability result, section save and restore.
- **Public surface (capability contract change)** — `rewrite_with_llm` and `rewrite_section_with_llm` now return `{ pendingChangeId, status: 'pending_human_review', summary: { charsBefore, charsAfter, deltaPct } }` instead of `MutationSummary`. Forks consuming these capabilities directly will need to update their result handlers; the cleanup-agent system prompt has been updated to match.
- **Section detection helper** — new `lib/orchestration/knowledge/section-detection.ts` exporting `detectSections`, `findSectionByMarker`, `spliceSection`. Isomorphic (browser + server); used by the cleanup editor UI to render one EditableSection per detected section.

### Changed

- **Auth bootstrap — first account on a fresh database becomes `ADMIN`.**
  `userCreateBeforeHook` (`lib/auth/config.ts`) promotes the first real account
  created on an empty database (email/password **or** OAuth) to `ADMIN`; every
  subsequent account is a regular `USER`. The promotion is one-time (gated on the
  `AuthBootstrap` marker, self-healing if a write is missed) and fails open — a
  DB error in the check never blocks signup. The seed unit formerly at
  `prisma/seeds/001-test-users.ts` is renamed to
  `prisma/seeds/001-system-owner.ts` and provisions a single non-login
  `system@sunrise.local` config-owner (`role: ADMIN`, `accountType: SERVICE`, no
  credential) instead of the login-able `admin@example.com` / `test@example.com`
  users. New export: `SYSTEM_USER_EMAIL` from `lib/auth/constants.ts`.
- **Orchestration seeds resolve the config owner deterministically** via
  `serviceAccountWhere` (the SERVICE account) rather than the first `ADMIN` row.
- The cleanup agent's system prompt (`prisma/seeds/020-cleanup-agent.ts`) adds rule #8 spelling out that LLM rewrites no longer auto-apply. Existing installs won't auto-pick-up the new prompt — the seed's `update: { isSystem: true }` is intentionally conservative; admins re-paste the prompt in the agent admin UI, or the next fresh install of the same agent gets it.

### Fixed

- **`PATCH /api/v1/admin/orchestration/settings` now accepts DB-managed model
  ids in `defaultModels`** (issue #302, Bug A). The handler hydrates the
  in-memory model registry from the `AiProviderModel` matrix before validating,
  so a discovery-added model (e.g. a date-stamped `gpt-5.5-pro-2026-04-23` that
  exists only in the DB, not the static registry) that the settings form offers
  in its dropdown is no longer rejected on save with `VALIDATION_ERROR` (400).
  Mirrors the other model-id paths (workflow execute, cost estimation) that
  already hydrate first.
- **`AiConversation` inbound unique key no longer triggers a phantom
  `ALTER INDEX ... RENAME` on every `prisma migrate dev`** (issue #283). The
  `@@unique([agentId, channel, fromAddress])` now pins its DB name with
  `map: "ai_conversation_inbound_key"`; Prisma 7's `migrate diff` ignored the
  `name:` argument for the DB object and re-derived the default name, injecting
  a spurious rename into every fork's generated migration. The Client-API
  compound key (`name:`) is unchanged, and existing deployed databases diff
  clean (no migration required).
- **Model discovery no longer mis-tiers date-stamped frontier models** (issue
  #302, Bug B). The name heuristics in `lib/orchestration/llm/model-heuristics.ts`
  now strip a trailing date stamp (`gpt-5.5-pro-2026-04-23`,
  `claude-3-5-sonnet-20241022`) before classifying, and recognise the flagship
  suffixes `pro` / `ultra` / `max` as frontier signals alongside `opus` and the
  o-series. A frontier "pro" model surfaced by discovery is now suggested as the
  `thinking` tier (→ `frontier` display) instead of falling through to
  `infrastructure` (→ `budget`). New export `stripModelDateStamp` from the same
  module. Operator review/override of a suggested tier is unchanged.
- **Knowledge document parsers no longer crash in a production build** (issues
  #315, #320). HTML and PDF ingestion threw only in the bundled production server
  (`next build && next start`) — invisible under `npm run dev` — so **any**
  production deployment (not just Vercel, where it first surfaced) returned a 500
  when ingesting those formats. Two independent bundling causes: jsdom ≥27's ESM
  `@exodus/bytes` fails to load under Next's production `require` path (pinned to
  `jsdom@^26`, with a Dependabot ignore for ≥27), and `pdf-parse` expects canvas
  globals (`DOMMatrix` et al.) that aren't present in the server bundle (now
  polyfilled). Parsers are also lazy-imported so a fork that doesn't ingest those
  formats never loads the browser-coupled deps.

### Security

- **Removed the documented-but-nonfunctional default seed credentials.** The
  README previously advertised `admin@example.com` / `test@example.com` with
  `password123`, but the seed never created the better-auth credential records,
  so those logins never worked. Sunrise now ships **zero default login
  credentials**; admin access is bootstrapped by the first-signup rule above.
- **Closed an admin re-bootstrap privilege-escalation window and related
  miscounts.** "Real human admin" is now a single predicate (`accountType:
  'HUMAN'`) routed through every admin count/list/guard — the last-admin
  self-delete guard, the bootstrap human-count, the admin dashboard stats, and
  the admin user list — so the non-login SERVICE config-owner can never be
  miscounted as an operator (which previously let the last human admin
  self-delete to zero and re-open the bootstrap). The SERVICE account is also
  immutable via the user-management API (`CANNOT_MODIFY_SYSTEM_ACCOUNT` /
  `CANNOT_DELETE_SYSTEM_ACCOUNT`), the bootstrap is gated on the persisted
  `AuthBootstrap` marker, and `SYSTEM_USER_EMAIL` is reserved at signup.

---

## [0.0.1] — 2026-05-30

> **Alpha release.** First tagged Sunrise release. Ships in `0.x` per
> [`VERSIONING.md`](./VERSIONING.md#0x-alpha-semantics--loose-by-design) —
> forks adopting this release should expect real merge work between any two
> `0.x` releases. The strict SemVer contract activates at `1.0.0`.

The entries below are the fork-readiness pass — the work that makes
Sunrise safe to fork and to merge upstream releases into.

### Added

- **Versioning infrastructure** — `lib/sunrise-version.ts` (`SUNRISE_VERSION`
  constant), `lib/app-version.ts` (`APP_VERSION` — the fork-owned counterpart
  derived from `package.json.version` via a direct import, eliminating the
  brittle `process.env.npm_package_version` detour), `VERSIONING.md`
  (public-surface contract), this `CHANGELOG.md`, and a `sunrise` field on
  the public `/api/health` response so any deployment exposes which Sunrise
  it's running. Includes `lib/validations/monitoring.ts` (Zod schema for
  runtime validation of the health-response shape at the client boundary).
- **Fork-extension seams** (the registries batch) — auto-wired `lib/app/`
  surface for forks to register their own capabilities, admin nav sections,
  rate-limit tiers/rules, and environment variables without touching platform
  code. Includes an ESLint app-boundary that keeps `lib/app/**` portable.
- **GDPR data erasure** — `eraseUser()` service with cascade / `SetNull`
  policies on every `User` FK, a last-admin guard, and an erasure-hook
  registry for app-side residual cleanup that the schema-level cascade can't
  reach (`lib/privacy/erasure-hooks.ts`). The seed of the full data-erasure
  pattern; see [`.context/privacy/data-erasure.md`](./.context/privacy/data-erasure.md).
- **Multi-tenancy playbook** — opt-in playbook with a `TENANCY_MODE`
  environment seam and an inert `lib/tenancy/client.ts` so a fork can retrofit
  Postgres RLS without forking the platform. Sunrise stays single-tenant by
  default. See [`.context/architecture/multi-tenancy.md`](./.context/architecture/multi-tenancy.md).
- **Public fork-onboarding guide** — `CUSTOMIZATION.md` at repo root, covering
  the app/platform model, the `lib/app/` extension surface, the `package.json`
  dependency/script policy, the database-schema split (your models go in
  `prisma/schema/app.prisma`), and the upstream-sync recipe.
- **Schema-folder split** — Prisma schema split into domain files under
  `prisma/schema/`, with `prisma/schema/app.prisma` reserved for fork-owned
  models. Keeps platform vs app models visually separable on every diff.
- **Migration baseline squash** — 106 dev-history migrations folded into a
  single fork-ready `prisma/migrations/` baseline. Forks adopting this
  release inherit a clean, reviewable migration history rather than the full
  pre-fork churn. See `.context/database/migrations.md` for the reconciliation
  recipe and `npm run db:drift-check` for the drift-detection tooling.
- **Capability quarantine / emergency-disable** — admin orchestration API
  surface for disabling a misbehaving capability without redeploying or
  unbinding it from agents. Includes quarantine-attribution metadata, a
  quarantined-capabilities banner on affected agent pages, and an active-
  quarantines dashboard panel under `/admin/orchestration`. See the
  orchestration admin API reference and `.context/admin/orchestration.md`.
- **Orchestration admin list endpoints — pagination, search, sort** —
  admin list endpoints under `/api/v1/admin/orchestration/**` (agents,
  knowledge documents) now accept paged/search/sorted query parameters,
  with corresponding admin tables wired to use them. Reduces the
  rehydration cost for forks running large agent/knowledge inventories.
- **Agent profiles** — shared persona / voice / guardrails library that
  multiple agents can attach, with override / append composition modes
  resolved at runtime. See `.context/admin/orchestration-agent-profiles.md`
  (admin UI) and `.context/orchestration/agent-profiles.md` (resolver).

### Changed

- **Rate limiting is middleware-driven.** Section caps for `/api/v1/**` are
  enforced by `proxy.ts` via the policy table at
  `lib/security/rate-limit-policy.ts` — new routes inherit the `api` cap
  automatically. Per-flow sub-caps (chat-stream, audio, upload, etc.) remain
  in the handlers. See [`.context/security/rate-limiting.md`](./.context/security/rate-limiting.md).
- **Knowledge-base default seeding is self-healing.** `npm run db:seed`
  re-derives the `kb_default` row when missing rather than failing fast on a
  pre-existing database that's lost the seed — relevant for forks pulling the
  squashed baseline into an existing dev environment.

---

[Unreleased]: https://github.com/human-centric-engineering/sunrise/compare/v0.24.0...HEAD
[0.24.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.22.1...v0.23.0
[0.22.1]: https://github.com/human-centric-engineering/sunrise/compare/v0.22.0...v0.22.1
[0.22.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.21.0...v0.22.0
[0.21.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.17.1...v0.18.0
[0.17.1]: https://github.com/human-centric-engineering/sunrise/compare/v0.17.0...v0.17.1
[0.17.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.12.1...v0.13.0
[0.12.1]: https://github.com/human-centric-engineering/sunrise/compare/v0.12.0...v0.12.1
[0.12.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.11.2...v0.12.0
[0.11.2]: https://github.com/human-centric-engineering/sunrise/compare/v0.11.1...v0.11.2
[0.11.1]: https://github.com/human-centric-engineering/sunrise/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.8.1...v0.9.0
[0.8.1]: https://github.com/human-centric-engineering/sunrise/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/human-centric-engineering/sunrise/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/human-centric-engineering/sunrise/compare/v0.0.1...v0.1.0
[0.0.1]: https://github.com/human-centric-engineering/sunrise/releases/tag/v0.0.1
