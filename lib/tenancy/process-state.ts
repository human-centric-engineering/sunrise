/**
 * Every module in `lib/` that holds process-global state, and what that state
 * is allowed to do across orgs (§108 t-712).
 *
 * **RLS cannot see a Node heap.** The policies §107 shipped confine what a
 * query returns; they say nothing about a `Map` a module built five minutes
 * ago and is about to serve to a different org. A cache keyed by something two
 * orgs share — an event type, a slug, a display name — is a cross-tenant read
 * that no policy, no test and no review of a SQL statement will ever catch.
 *
 * Until this manifest existed the only control was a grep an operator was
 * asked to run at every upstream sync, and a grep is not run. (That grep also
 * could not have worked: it looked for `new Map(`, and every cache in this
 * tree is written `new Map<string, X>()`.) This file is the roster;
 * `tests/unit/lib/tenancy/process-state.test.ts` is the scanner that holds it
 * level with the tree, in both directions — a holder with no row fails, and a
 * row whose holder is gone fails, because a stale row is a lie that reads like
 * a decision.
 *
 * **It holds it level with what it can SEE.** A holder built by a factory the
 * scanner does not know by name has no syntax saying it holds state, and
 * three review rounds on the PR that introduced this file each turned up more
 * of them. So the roster is a build failure for the shapes the scanner knows
 * and a review step for the rest — the step is in
 * `.context/tenancy/context.md`, and it is one question, below.
 *
 * ## Adding process-global state
 *
 * Add a row. Choose the posture from the vocabulary below by asking one
 * question: **if two orgs used this install, could one org's entry be served
 * to the other?** If the answer is "no, because the key is unique across
 * orgs", say which key. If it is "yes, and that is fine", say why it is fine
 * and what would make it not fine. If it is "yes, and it is not fine", that is
 * a defect and the `why` names the task that fixes it.
 *
 * ## The line in the file
 *
 * Every row whose posture carries a DECISION — anything but `no-tenant-data`
 * — also has a one-line `Tenancy posture:` in its module docblock, so the
 * reader who opens the file rather than this one sees it. The
 * `no-tenant-data` rows deliberately do not: a line in each of those saying
 * "this holds no tenant data, see the manifest" is noise that dilutes the
 * ones that say something, and every line here is a merge a fork pays for.
 * (No count is quoted, here or in the test: a number in a comment is a
 * measurement that rots on the next commit, and this file is the
 * measurement.) The manifest is complete for what the scanner can see plus
 * what has been added to it by hand; the inline line is the decision.
 *
 * ## What is NOT process-global state
 *
 * A `const` lookup table — `new Set(['a', 'b'])` — is not state: it is written
 * once at module load from literals and never again. Class fields are not
 * either, except through the module-level instance that holds them, which is
 * what the row covers. Anything under `lib/app/**` or `lib/framework/**` is a
 * fork's own and is not scanned (`platform.reserved-tiers`); a fork holding
 * tenant-affecting state of its own wants a manifest like this one.
 *
 * @see .context/architecture/multi-tenancy.md — the sync checklist that used to carry the grep
 * @see .context/tenancy/context.md — the review-checklist entry that points here
 * @see .context/architecture/multi-tenancy-design.md — decision Q4, the shared-by-decision aggregates
 */

/**
 * What a holder is allowed to do across orgs. Closed on purpose: a free-text
 * posture is a sentence nobody can scan for, and the point of the vocabulary
 * is that `shared-by-decision` and `mixes-orgs` can be counted.
 */
export type TenancyPosture =
  /**
   * Holds nothing derived from a tenant row: code registrations and fork-seam
   * registries, one-shot init latches, process guards, stateless singletons
   * and shared handles. Nothing tenant-owned can enter, so nothing can cross.
   */
  | 'no-tenant-data'
  /**
   * Caches rows the classification calls system or global config
   * (`lib/tenancy/classification.ts`). Those rows have no `orgId` by
   * construction, so one process-wide copy is the whole truth. Reclassifying a
   * model as tenant-owned invalidates the row — that is the check.
   */
  | 'global-config'
  /**
   * Tenant data keyed by an id unique across orgs — a cuid primary key, a
   * credential id. Two orgs cannot collide on the key, so entries cannot be
   * served to the wrong org. Where the holder has a shared size cap, the `why`
   * names it: a cap is a noisy-neighbour question, not an isolation one.
   */
  | 'row-keyed'
  /**
   * Tenant data partitioned by org id. **No holder here keys the audited
   * system scope**: all three refuse it instead.
   *
   * The rule the §108 t-712 audit produced, which is what to apply to a new
   * one — **look at what the cache's FILL QUERY filters on, not at what the
   * cache is keyed by**:
   *
   *   • filters on an id unique across orgs (a cuid `findUnique`) — the
   *     bypass returns the same row an org scope would, so a system-scoped
   *     fill is harmless and `keyRateLimitCache` does exactly that on purpose;
   *   • filters on anything two orgs share — an `eventType`, a per-org-unique
   *     SLUG, a pattern number — and under `app.bypass_rls` the query answers
   *     from an arbitrary org, or from all of them at once. Cache that and a
   *     later caller is served another org's rows. Refuse the scope.
   */
  | 'org-keyed'
  /**
   * A tenant-affecting aggregate deliberately shared across every org, because
   * what it protects is shared: an upstream provider's API key, a third party's
   * host, this process. Decision Q4, 2026-08-27. The `why` carries the trigger
   * that should make someone revisit it.
   */
  | 'shared-by-decision'
  /**
   * An `AsyncLocalStorage`. The holder is module-global; its contents are
   * per-call-stack and are never shared between requests — which is the
   * property `runAsOrg` is built on.
   */
  | 'async-local'
  /**
   * Holds tenant data that is not partitioned by org and should be. A declared
   * defect: the `why` names the task that fixes it. Nothing should sit here
   * without one, and nothing should be added here to make the scanner quiet.
   */
  | 'mixes-orgs';

export interface ProcessStateDeclaration {
  /** Repo-relative path. */
  file: string;
  /**
   * The module-level identifiers this row covers. A file appears more than
   * once when its holders have different postures.
   */
  holders: readonly string[];
  posture: TenancyPosture;
  /** What the entries are keyed by. Required in spirit for every keyed posture. */
  keyedBy?: string;
  /** One sentence, written to be read by whoever hits this file at the next sync. */
  why: string;
}

/**
 * The roster. Ordered by posture — the tenant-touching ones first, because
 * they are the ones worth reading — and by path within a posture.
 */
export const PROCESS_STATE: readonly ProcessStateDeclaration[] = [
  // ───────────────────────────────────────────────────────────────────────
  // mixes-orgs — declared defects, each with the task that fixes it
  //
  // Empty again, and the vocabulary is what keeps the value: the posture exists
  // so a defect that cannot be fixed in the change that finds it is DECLARED
  // rather than described in a commit message nobody reads again. Two rows have
  // passed through it — `lib/admin/logs.ts` (§108 t-714) and the MCP session map
  // (§108 t-716) — and BOTH were found by reading these rows back against the
  // tree, neither by a test. That is the argument for keeping the rows honest
  // rather than for trusting the scanner.
  // ───────────────────────────────────────────────────────────────────────

  // ───────────────────────────────────────────────────────────────────────
  // org-keyed
  // ───────────────────────────────────────────────────────────────────────
  {
    file: 'lib/admin/logs.ts',
    holders: ['globalForLogs'],
    posture: 'org-keyed',
    keyedBy: 'the org stamped on each entry; the query filters to the reader’s',
    why: "One process-wide ring holding every org's lines, scoped at the QUERY rather than partitioned — at multi an org admin used to see every other org's messages, context and meta, searchable (§108 t-714). An entry produced outside any tenant scope — boot, a runAsSystem job, a platform credential — is stamped null and is readable at single (one org, nothing to confine) but at multi only by a reader who is also outside an org. A platform operator therefore has no cross-org view here until §111; owner's ruling, 2026-09-23. Two things stay shared because the ring is: the 1000-entry cap, so a noisy org evicts a quiet one's lines, and the entry id counter, so a gap in the ids an org sees tells it roughly how much everyone else logged. A timer whose work belongs to the process rather than to one org is armed through runDetached, so it stamps nothing rather than whichever org happened to build the holder (§108 t-715) — no timer in the tree needs that today, since the one that did went with the stateful MCP transport (§39 t-718).",
  },
  {
    file: 'lib/orchestration/hooks/registry.ts',
    holders: ['hookCacheByOrg'],
    posture: 'org-keyed',
    keyedBy: 'org id — the system scope is refused, not keyed',
    why: "AiEventHook is tenant-owned and eventType is a label every org shares, so the one process-wide map this replaced dispatched whichever org refreshed it last to all of them — org B's event to org A's URL, signed with org A's secret (§108 t-712).",
  },
  {
    file: 'lib/orchestration/chat/context-builder.ts',
    holders: ['cache'],
    posture: 'org-keyed',
    keyedBy: 'org id, then context type + entity id + optional user id',
    why: "Keyed by org because the rest of the key is not unique across orgs — `pattern` keys by a pattern NUMBER over tenant-owned AiKnowledgeChunk rows, and a fork's contributor is handed the caller's own type and id — so a user in two orgs would have been served one org's knowledge inside the other's prompt (§108 t-712, review round 1); the 500-entry cap is still shared, which costs a rebuild and never a wrong answer.",
  },
  {
    file: 'lib/orchestration/mcp/tool-registry.ts',
    holders: ['mcpSystemAgentIdByOrg'],
    posture: 'org-keyed',
    keyedBy: 'org id — the system scope is refused, not keyed',
    why: "Agent slugs are unique per org (§107 t-708), so each org holds its own `mcp-system` agent and a single process-wide id would hand org B org A's agent — its disabled capabilities invisible under B's scope, its cost rows misattributed. The lookup filters on the SLUG, which is exactly what two orgs share, so the system scope is refused rather than given a partition (§108 t-712 audit).",
  },

  // ───────────────────────────────────────────────────────────────────────
  // row-keyed — tenant data, keyed by an id no two orgs share
  // ───────────────────────────────────────────────────────────────────────
  {
    file: 'lib/orchestration/capabilities/dispatcher.ts',
    holders: ['globalForDispatcher'],
    posture: 'row-keyed',
    keyedBy: 'agent id for the binding maps; capability slug for the rest',
    why: 'The dispatcher instance holds capability handlers, guards and per-slug limiters, which are global config, plus per-agent capability bindings keyed by the agent cuid — the strictest of the two is what this row declares, and the bindings are what a fork adding a cache here must key the same way.',
  },
  {
    file: 'lib/orchestration/knowledge/resolveAgentDocumentAccess.ts',
    holders: ['cache'],
    posture: 'row-keyed',
    keyedBy: 'agent id',
    why: 'A resolved document-access set per agent cuid, invalidated on grant mutations; the 60-second TTL is the window in which a revoked grant still answers, and it is the same window at single and multi.',
  },
  {
    file: 'lib/orchestration/llm/org-provider-policy.ts',
    holders: ['policyCache', 'providerRowCache'],
    posture: 'row-keyed',
    keyedBy: 'org id (policies); provider slug (provider rows)',
    why: "Each org's approved-provider policy, filled by a `findUnique` on the org id, so a system-scoped fill returns the same row an org scope would; and each provider row's id and jurisdiction, global config keyed by a slug unique install-wide (§120 t-742). A write through the org providers API clears that org's entry and a provider-row write clears the row's; the 60-second TTL is the window in which another process may still answer with a revoked grant. Read only at multi.",
  },
  {
    file: 'lib/orchestration/llm/org-provider-keys.ts',
    holders: ['lookupCache', 'lastWarned'],
    posture: 'row-keyed',
    keyedBy: 'org id and provider row id',
    why: "Each org's saved-key row for a provider row — its id, version and sealed key, never the opened key — filled by a `findUnique` on (orgId, providerConfigId), so an entry is that org's whatever scope filled it (§137 t-1044). A save or removal through the module clears that entry, and a reseal clears every one; the 60-second TTL is how long another process may still use a removed or replaced key, or not yet use a new one. Beside it, when each org's refusal for a row was last logged, keyed the same way, so a refused org logs once a minute rather than on every reachability check. Read only at multi, for an org in scope.",
  },
  {
    file: 'lib/orchestration/llm/spend-caps.ts',
    holders: ['orgEntries', 'orgCapEntries', 'windowEntries'],
    posture: 'row-keyed',
    keyedBy: 'org id',
    why: "Each org's spend in its budget window, its cap (§110 t-788) and the window itself (t-1150), filled by an `aggregate` filtered on `orgId`, a `findUnique` on the org id, and the app's window function called with that org id, so an entry is that org's whatever scope filled it. A caps write through the orgs API clears that org's cap; `logCost` adds this process's rows to its total. The 10-second (spend) and 30-second (cap, window) TTLs are how long another process's spend or write, or a changed window, can go unseen; a cached window is read again once now passes its end.",
  },
  {
    file: 'lib/billing/balance/ledger.ts',
    holders: ['movedListeners'],
    posture: 'no-tenant-data',
    why: 'Code registrations: the functions told of each committed balance change (the reserve check’s cache). It holds functions, never a row or an amount.',
  },
  {
    file: 'lib/billing/balance/gate.ts',
    holders: ['balanceEntries', 'ratedEntries'],
    posture: 'row-keyed',
    keyedBy: 'org id',
    why: "Each org's spendable prepaid balance as the reserve check reads it (§144 t-1216), filled by a `findUnique` and an `aggregate` on that org id run as that org, so an entry is that org's whatever scope filled it. Each balance change this process commits moves it; the 10-second TTL is how long another process's debit or grant can go unseen, the trade the spend caps make. `ratedEntries` holds, per org, which models the org's price list version rates in its balance key (§144 t-1224), filled from that org's pricing terms and account read as that org and the install-wide published version; its 10-second TTL is how long a new version or term can go unseen by the unrated-model check.",
  },
  {
    file: 'lib/problem-log/store.ts',
    holders: ['fullUntil', 'quietUntil'],
    posture: 'row-keyed',
    keyedBy: 'org id',
    why: 'Until when an org that reached its hourly problem log limit is not asked about again (t-1269), filled by a count filtered on that org id. An entry goes the first time the org is asked about after its minute; there are at most two per org: the limit, and the share of it browser crashes may use. `quietUntil` holds a time and no org: when the log may next say that a session could not be read.',
  },
  {
    file: 'lib/problem-log/capture.ts',
    holders: ['globalStores', 'running', 'waiting', 'pausedUntil', 'quietUntil'],
    posture: 'shared-by-decision',
    keyedBy: 'nothing: one queue for the process',
    why: 'The queue of problem log writes and the pause after one fails (t-1269), one per process because the database they protect is one. Each waiting entry carries its own org and is written inside it. An org with a burst of failures can fill the hundred places, and another org’s failure is then only logged; revisit it if one org’s outage is seen to hide another’s. `quietUntil` is when the log may next say that entries are being dropped. `globalStores` is a handle on the async-local stores the guards enter.',
  },
  {
    file: 'lib/security/org-request-cap.ts',
    holders: ['globalForOrgCaps', 'capEntries', 'memberships', 'windows'],
    posture: 'row-keyed',
    keyedBy: 'org id (memberships: user id + org id)',
    why: "Each org's `quotas.requestsPerMinute` and its request window (§110 t-789), filled by a `findUnique` on the org id, and counted only for the org a verified principal acts for; and whether a user may enter an org, filled by the guards' membership read for that pair. The cap cache is on globalThis so the orgs API, in the server bundle, clears the copy the proxy reads; the 30-second TTLs are how long another process may enforce an old cap, or count a removed member. The windows are per process, like the section tiers.",
  },
  {
    file: 'lib/tenancy/host-routing.ts',
    holders: ['globalForHostRouting', 'hostCache'],
    posture: 'row-keyed',
    keyedBy: 'subdomain name',
    why: 'Which org a subdomain names (§140 t-1138), filled by a `findUnique` on the name, unique across the install, so an entry is the one org that holds it. Only a LIVE name of an ACTIVE org is a found answer. On globalThis so a release or revocation in the server bundle drops the copy the proxy reads. The 30-second (found) and 10-second (not found) TTLs are how long another process may serve a name after it stops being live; a released name is held for 90 days, so no other org can hold it inside that window. A failed lookup is never cached.',
  },
  {
    file: 'lib/orchestration/llm/budget-mutex.ts',
    holders: ['locks'],
    posture: 'row-keyed',
    keyedBy: 'agent id',
    why: 'A serialising lock per agent cuid, so two orgs never contend for the same lock and the TOCTOU window it closes is per agent, as the file header says.',
  },
  {
    file: 'lib/orchestration/mcp/protocol-handler.ts',
    holders: [
      'keyRateLimitCache',
      'keyRateLimitCacheAt',
      'keyRateLimitRefresh',
      'keyRateLimitRetryAt',
    ],
    posture: 'row-keyed',
    keyedBy: 'MCP API key id',
    why: "Key ids are unique across orgs so one map is correct, but filling it is not automatic — the refresh runs under runAsSystem because it inherited the refreshing org before §108 t-712 and silently dropped every other org's override for five minutes.",
  },
  {
    file: 'lib/security/rate-limit-credentials.ts',
    holders: ['verified', 'inFlight', 'lookupBudget'],
    posture: 'row-keyed',
    keyedBy:
      'a SHA-256 digest of the presented credential, mapping to the stored key or token id (the lookup budget: client IP)',
    why: "Answers only which credential row a presented value names, for the rate-limit bucket (#701); a value and the row id it maps to are unique across orgs, and scopes and the access decision stay with the route's own resolver. The shared 1000-entry cap is a noisy-neighbour question: an evicted entry costs one more lookup, not a wrong bucket. A revoked key keeps its own bucket until its entry's next re-check (under a minute), or for at most 2x the TTL while the database is failing (the route still refuses the key either way). `inFlight` holds a lookup only until it settles, under the same digest; `lookupBudget` counts cold lookups per client IP, which every org behind that IP shares by decision, like the IP request buckets.",
  },
  {
    file: 'lib/orchestration/mcp/singletons.ts',
    holders: ['rateLimiter'],
    posture: 'row-keyed',
    keyedBy: 'MCP API key id, or that and a tool slug, inside McpRateLimiter',
    why: "Key ids are unique across orgs and the read is keyed by the CALLER's own key — protocol-handler.ts asks check(auth.apiKeyId), so no caller can reach another org's counter. It is the only holder left in that file. A session manager sat beside it with the same lazy-singleton shape and needed a different answer (org-keyed, §108 t-716) until §39 t-718 deleted the stateful MCP transport — which is why the posture question is asked per holder rather than per file.",
  },

  // ───────────────────────────────────────────────────────────────────────
  // shared-by-decision — Q4, 2026-08-27
  // ───────────────────────────────────────────────────────────────────────
  {
    file: 'lib/orchestration/engine/outbound-rate-limiter.ts',
    holders: ['retryAfterDeadlines', 'hostLimiters'],
    posture: 'shared-by-decision',
    keyedBy: 'outbound hostname',
    why: "What the limit protects is the third-party host, which every org shares, so one org can spend another's budget against it — revisit if per-org outbound quotas land (§110).",
  },
  {
    file: 'lib/orchestration/llm/spend-caps.ts',
    holders: ['globalEntry'],
    posture: 'shared-by-decision',
    keyedBy: 'nothing — one install-wide total',
    why: "The global monthly budget is the operator's ceiling on the shared provider keys (§110 t-788), so its spend total sums every org's spend on them (calls on an org's own key are left out, §137) and one org's spend counts against every org's calls. It is compared with the global cap, and shown only in the install org (`getGlobalCapStatus`); a customer org is told only whether the cap is reached. Revisit if the global cap is ever made per org.",
  },
  {
    file: 'lib/orchestration/llm/circuit-breaker.ts',
    holders: ['breakers'],
    posture: 'shared-by-decision',
    keyedBy: 'provider slug and credential identity',
    why: "A breaker guards the upstream credential, so it is keyed on (slug, credential identity) (§120 t-744): the bare slug for the install's shared credential, which every org using it shares by decision — a breaker that credential trips pauses all of them — and slug + identity for a credential a fork's resolver gives one org, whose failures pause only that org.",
  },
  {
    file: 'lib/orchestration/llm/in-flight-counter.ts',
    holders: ['counts'],
    posture: 'shared-by-decision',
    keyedBy: 'provider slug and credential identity',
    why: 'A saturation gauge for the process against one upstream credential, read by the live-engine dashboard as "this worker\'s load"; keyed like the breaker (§120 t-744), so a per-org credential is counted on its own.',
  },
  {
    file: 'lib/orchestration/maintenance/idle-gate.ts',
    holders: ['globalForIdleGate', 'gate'],
    posture: 'shared-by-decision',
    keyedBy: 'nothing — one horizon for the process',
    why: 'The tick sweeps every org in one pass (§108 t-711) and arms the gate only when no org found work and the earliest next run across all orgs is far enough away, so one skip decision covering every org is the correct shape rather than a compromise.',
  },
  {
    file: 'lib/security/sealed-stores.ts',
    holders: ['stores', 'registrationFailed', 'appInit'],
    posture: 'global-config',
    why: "The places that keep sealed secrets, registered from code by core and by the fork's init, and whether that init failed. It holds no value: the reseal walk asks each store for its rows inside runAsSystem, because re-keying is install-wide (§137 t-1043).",
  },
  {
    file: 'lib/security/rate-limit-stores/index.ts',
    holders: ['_store'],
    posture: 'shared-by-decision',
    keyedBy: 'the caller token the limiter was given — session user id, or client IP',
    why: "The counters behind the two ASYNC store-backed limiters only — every sync limiter holds its own LRU — shared because a cap protects this deployment's endpoint and the key is who is calling rather than which org they are in.",
  },
  {
    file: 'lib/security/rate-limit.ts',
    holders: [
      'tierRegistry',
      'RATE_LIMIT_TIERS',
      'authLimiter',
      'apiLimiter',
      'passwordResetLimiter',
      'contactLimiter',
      'waitlistLimiter',
      'waitlistInviteWaveLimiter',
      'verificationEmailLimiter',
      'adminLimiter',
      'adminOrgReadLimiter',
      'orchestrationAdminLimiter',
      'mcpLimiter',
      'acceptInviteLimiter',
      'uploadLimiter',
      'inviteLimiter',
      'cspReportLimiter',
      'audioLimiter',
      'imageLimiter',
      'chatLimiter',
      'consumerChatLimiter',
      'embedChatLimiter',
      'synthesisLimiter',
      'pairwiseVerdictLimiter',
      'exportLimiter',
      'cleanupRefineLimiter',
      'providerKeyTestLimiter',
      'subdomainClaimLimiter',
      'inboundLimiter',
    ],
    posture: 'shared-by-decision',
    keyedBy:
      'the caller token each limiter is checked with — a session user id, or a client IP; `providerKeyTestLimiter` is checked with the org id (one bucket for saves, one for tests), so an org’s admins share each cap on vendor calls made on its keys, and `subdomainClaimLimiter` with the org id, so an org’s admins share its cap on name claims',
    why: "Each section and per-flow limiter closes over its OWN LRU of caller tokens — not the pluggable store, which only the two async limiters use — and the cap protects this deployment's endpoint rather than any org, so the key is who is calling rather than which org they are acting in; an IP is shared by everyone behind it, orgs included. The exceptions are `providerKeyTestLimiter` and `subdomainClaimLimiter`, keyed by org on purpose: one caps vendor calls made on one org's keys, the other one org's guesses at the reserved and blocked names, however many of its admins make them.",
  },
  {
    file: 'lib/security/rate-limit.ts',
    holders: ['agentChatLimiter', 'apiKeyChatLimiter'],
    posture: 'row-keyed',
    keyedBy: 'agent id + user id, and the API key hash',
    why: "The two dynamic limiters take their cap from a tenant-owned row (an agent's or a key's `rateLimitRpm`), so unlike the section tiers they are per-row — and both keys are built from ids unique across orgs, so no two orgs share a bucket.",
  },

  // ───────────────────────────────────────────────────────────────────────
  // global-config — rows with no org by classification
  // ───────────────────────────────────────────────────────────────────────
  {
    file: 'lib/orchestration/llm/model-registry-db-hydrate.ts',
    holders: ['dbHydratedAt', 'dbFailedAt', 'inflight'],
    posture: 'global-config',
    why: 'Hydrates the model registry from AiProviderModel, a global-config model, and holds only the freshness and failure stamps and the in-flight promise that de-duplicates concurrent hydrations.',
  },
  {
    file: 'lib/orchestration/llm/model-registry.ts',
    holders: ['state', 'dbSourced', 'lastRegistered', 'inflightRefresh'],
    posture: 'global-config',
    why: 'The AiProviderModel catalogue with its fallback map, refreshed behind one in-flight promise; no row in it belongs to an org. `dbSourced` records which of its figures a hydrate wrote, so the catalogue and its provenance move together, and `lastRegistered` holds the rows last hydrated so an OpenRouter rebuild re-applies them.',
  },
  {
    file: 'lib/orchestration/llm/provider-manager.ts',
    holders: ['instanceCache', 'viewKeys', 'ownKeyViews'],
    posture: 'shared-by-decision',
    keyedBy: 'provider slug (rows), then credential identity (clients)',
    why: "AiProviderConfig rows, a global-config model whose slugs are unique install-wide, each holding the clients built from it ONE PER CREDENTIAL IDENTITY (§120 t-744): the credential seam may give two orgs different keys for one row, so a client is never shared across identities, and an org only ever reaches the client for the identity the resolver gave it in its own context. Clients on the install's shared credential are shared by every org by decision. `viewKeys` maps each handed-out view to that (slug, identity) key, for the breaker, and `ownKeyViews` holds the views whose identity is an org's own key from core's store (§137), so the spend gate and cost marking can tell them apart.",
  },
  {
    file: 'lib/orchestration/llm/provider-selector.ts',
    holders: ['modelCache'],
    posture: 'global-config',
    why: 'A 30-second copy of the AiProviderModel rows the selector ranks.',
  },
  {
    file: 'lib/orchestration/llm/settings-resolver.ts',
    holders: ['settingsCache'],
    posture: 'global-config',
    why: "The AiOrchestrationSettings singleton's stored defaultModels map; the singleton cannot take an orgId at all.",
  },
  {
    file: 'lib/orchestration/mcp/config.ts',
    holders: ['cached', 'cachedAt'],
    posture: 'global-config',
    why: 'The McpServerConfig singleton, the other row that cannot take an orgId.',
  },
  {
    file: 'lib/orchestration/mcp/prompt-registry.ts',
    holders: ['cachedPrompts', 'cachedAt'],
    posture: 'global-config',
    why: 'McpExposedPrompt rows, which the classification calls global config: what this install exposes over MCP is one list.',
  },
  {
    file: 'lib/orchestration/mcp/resource-registry.ts',
    holders: ['cachedResources', 'cachedAt'],
    posture: 'global-config',
    why: 'McpExposedResource rows, the same global list as the prompts — the per-org part of an MCP call is the agent, which tool-registry keys by org.',
  },
  {
    file: 'lib/orchestration/mcp/tool-registry.ts',
    holders: ['cachedTools', 'cachedAt', 'cacheGeneration'],
    posture: 'global-config',
    why: 'McpExposedTool joined to AiCapability, both global config; the per-agent disable filter is deliberately a live query so it stays coherent with admin changes without a second cache.',
  },
  {
    file: 'lib/orchestration/settings.ts',
    holders: ['settingsCache'],
    posture: 'global-config',
    why: 'The AiOrchestrationSettings singleton as the rest of the platform reads it.',
  },

  // ───────────────────────────────────────────────────────────────────────
  // async-local — module-global holder, per-call-stack contents
  // ───────────────────────────────────────────────────────────────────────
  {
    file: 'lib/auth/pending-signup.ts',
    holders: ['pendingSignupState', 'invitationAcceptedState', 'redeemedInvitationState'],
    posture: 'async-local',
    keyedBy: "better-auth's own per-request state",
    why: 'Carries the membership — and so the org id — a signup will write, and whether it redeemed an invitation and which one (#1136), between three better-auth hooks on one request; the handles are module-level, the payload is per request, which is the same shape as `invitedSignupContext` beside it. Per module graph on purpose, for the same reason as that row.',
  },
  {
    file: 'lib/logging/request-scope.ts',
    holders: ['globalForRequestScope', 'requestScope'],
    posture: 'async-local',
    why: 'The request id of the call stack being served, entered by the guards and read by `recordFailure()` for its log line, and the user id and org the guard admitted, read by the problem log to say whose failure it was. On globalThis so every module graph reads one store, and so `lib/errors/failure.ts`, which reaches the client bundle, can read it without importing `node:async_hooks`. It decides nothing.',
  },
  {
    file: 'lib/errors/browser-crash.ts',
    holders: ['reports'],
    posture: 'no-tenant-data',
    why: 'Runs in the browser only: a WeakMap from a crash to the reference the server gave it, so one crash is reported once.',
  },
  {
    file: 'lib/errors/failure.ts',
    holders: [
      'globalForProblemLog',
      'globalForRequestScope',
      'globalForFailures',
      'globalForErrorOrgs',
      'globalForErrorRequests',
      'errorRequests',
      'recorded',
    ],
    posture: 'no-tenant-data',
    why: 'A handle on the store above and on the problem log’s capture function, and a WeakMap from an error object to the reference, request id and problem log entry it was recorded under, so one error thrown on through several handlers keeps one reference; and a WeakMap from an error object to the first request it was recorded in, so one kept and thrown again is not taken for the later request’s. On globalThis so it also holds between a route and `instrumentation.ts`, which are separate module graphs. Used only for the same request, and an entry goes when its error does.',
  },
  {
    file: 'lib/auth/signup-mode.ts',
    holders: ['invitedSignupContext'],
    posture: 'async-local',
    why: 'Carries "this sign-up came from an invitation" down one call stack, so a concurrent open sign-up cannot see it. Per module graph on purpose, unlike the three stores below (#1138): it is set by `runInvitedSignup` around an `auth.api` call and read by that same `auth` instance\'s hooks, so writer and reader are always in the graph serving the auth request, and no singleton built in another graph reads it.',
  },
  {
    file: 'lib/db/tenancy-extension.ts',
    holders: ['txScope'],
    posture: 'async-local',
    why: "Marks the call stack that is already inside a transaction so the data layer sets the org GUC once per transaction rather than per operation. Per module graph on purpose, unlike the three stores below (#1138): it is set by one extended client's `$transaction` and read by the ops bound to that transaction, which run through the same client (the `tx` it hands the callback), so whichever graph the callback's code came from, it meets the scope that opened it.",
  },
  {
    file: 'lib/orchestration/llm/spend-caps.ts',
    holders: ['globalForPaidCallHold', 'paidCallHold', 'globalForOperatorPaid', 'operatorPaidCall'],
    posture: 'async-local',
    why: "One chat turn's hold on paid calls, set when the turn goes on, on a local model, past a reached budget (§110 t-788), and whether its agent's own budget is among them, which is all that holds a call on the org's own key (§137); the gate reads it for every paid call that turn makes. The handle is on globalThis (#1138) so a capability running in another module graph meets the same hold; the hold is per turn, and a nested turn runs under its own. And whether a call is the operator's spend on an org's behalf (§132 t-1252, the embedding switch), which the gate holds to the global cap only; per call, set around it and nowhere else.",
  },
  {
    file: 'lib/billing/balance/gate.ts',
    holders: ['globalForAdmission'],
    posture: 'async-local',
    why: 'Whether the work a call runs in was admitted when it started (§144 t-1216): a chat turn once its check passed, a workflow execution as it started or resumed. The spend gate reads it to leave admitted work alone, since work already running is never stopped by the balance. The handle is on globalThis (#1138) so a capability running in another module graph sees the same admission; the marker is per unit of work.',
  },
  {
    file: 'lib/orchestration/privacy/scope.ts',
    holders: ['globalForPrivacyScope', 'privacyScopeStore'],
    posture: 'async-local',
    why: "The LLM privacy layer's scope for one chat turn or workflow execution (§127 t-991): its org, agent, user, known values and the per-type counts its provider calls add up to. The handle is on globalThis (#1138) so a model call a capability makes in another module graph reads the turn's scope, not an ephemeral one; the scope itself is per turn or execution, and each workflow step runs in a child of it.",
  },
  {
    file: 'lib/auth/subject-context.ts',
    holders: ['globalForSubject', 'subjectContext'],
    posture: 'async-local',
    why: "Whose rows one request may read (§115 t-800): the principal a guard entered and that request's memoised policy answer. The handle is on globalThis (#1138) so a client built in another module graph narrows the same way; the store is per request, and nothing outside a guarded handler sees one.",
  },
  {
    file: 'lib/tenancy/context.ts',
    holders: ['globalForTenancy', 'tenantContext', 'errorOrgs'],
    posture: 'async-local',
    why: '`errorOrgs` is a WeakMap from an error object to the org it was thrown in (t-1269), read only to choose whose problem log a failure goes in; an entry goes when its error does, and an error that left two orgs names neither. The rest is the tenant context itself: the store every other posture in this file is ultimately defined against. The handle is on globalThis (#1138) so every module graph shares one store (a singleton built in the instrumentation graph must see the org a route entered); the contents are still per call stack.',
  },

  // ───────────────────────────────────────────────────────────────────────
  // no-tenant-data — code registrations, latches, guards, handles
  // ───────────────────────────────────────────────────────────────────────
  {
    file: 'lib/account-sections/registry.ts',
    holders: ['sections', 'appInit'],
    posture: 'no-tenant-data',
    why: 'Account-page sections a fork registers from code.',
  },
  {
    file: 'lib/admin-nav/registry.ts',
    holders: ['appSections', 'appArrangement', 'appBackLabel'],
    posture: 'no-tenant-data',
    why: 'Admin nav sections, the one nav arrangement and the way-back label a fork registers from code.',
  },
  {
    file: 'lib/analytics/client.ts',
    holders: ['analyticsClient', 'initPromise', 'initWarningLogged'],
    posture: 'no-tenant-data',
    why: 'The configured analytics provider, its one-shot init promise and a warn-once latch.',
  },
  {
    file: 'lib/auth/access-explainer-registry.ts',
    holders: [
      'CORE_AREA_KEYS',
      'CORE_PERMISSION_KEYS',
      'areas',
      'platformOnly',
      'sections',
      'audiences',
      'permissions',
      'permissionOverrides',
    ],
    posture: 'no-tenant-data',
    why: 'The words and grouping an app registers for the access explainer from code (§143 t-1090, t-1100): areas by key, platform-only surfaces, section audiences and its own sections, the permission rows it adds and the core rows it changes, plus the sets of core area and permission keys built once from constants. Text, admin paths and which roles may do what; nothing about any org or person.',
  },
  {
    file: 'lib/auth/access-explainer.ts',
    holders: ['appInit', 'warnedMissingKeys'],
    posture: 'no-tenant-data',
    why: 'The one-shot latch on the app’s access-explainer init, and a warn-once latch over the catalogue keys the app named that are missing (§143 t-1090). Message keys only; nothing about any org or person.',
  },
  {
    file: 'lib/auth/admin-tier.ts',
    holders: [
      'appPages',
      'appPagesView',
      'appPageTiers',
      'appPageTiersView',
      'appPageRequires',
      'appPageRequiresView',
      'namedTiers',
      'namedTiersView',
      'closedSections',
      'closedSectionsView',
      'appEveryViewerPages',
      'appEveryViewerPagesView',
      'everyViewerPagesView',
    ],
    posture: 'no-tenant-data',
    why: 'Admin page patterns a fork lists as org-tier from code (t-817), the named tiers it registers and the pages it declares for each (t-999), the switch key a page requires (t-1034), the core sections it closes to org admins for the whole install (t-929), the pages it opens to every admin viewer (#1456), and a frozen copy of each rebuilt when it changes. A named tier holds the fork’s holds() function when it gave one (with none, the policy reads the membership grant, t-1123), which looks up who holds it per request; it stores nobody’s answer.',
  },
  {
    file: 'lib/auth/org-tier-admin-pages.ts',
    holders: ['appInit', 'combined', 'everyViewer'],
    posture: 'no-tenant-data',
    why: 'The one-shot latch on the fork’s org-tier page init (t-817), and core’s and the fork’s page patterns combined once, the org-tier list and the every-viewer list (#1456) each.',
  },
  {
    file: 'lib/auth/admin-landing.ts',
    holders: ['loggedLandingProblems'],
    posture: 'no-tenant-data',
    why: 'Which named-tier landings the fork configured wrongly have already been logged (t-999), as tier and path pairs from code, so each is said once per process.',
  },
  {
    file: 'lib/auth/config.ts',
    holders: ['auth'],
    posture: 'no-tenant-data',
    why: 'The better-auth instance: a configured handler whose sessions and accounts live in the database rather than in it, and the org a session acts in is resolved per request by the guards.',
  },
  {
    file: 'lib/auth/authorization.ts',
    holders: ['warnedOwnerlessKinds', 'appPolicy', 'registrationFailed', 'appInit'],
    posture: 'no-tenant-data',
    why: "A fork's registered policy, whether registering it failed, and the kinds already warned about once — the policy's per-request inputs are arguments, not state.",
  },
  {
    file: 'lib/auth/user-created-hooks.ts',
    holders: ['hooks', 'appInit'],
    posture: 'no-tenant-data',
    why: 'User-created callbacks a fork registers from code.',
  },
  {
    file: 'lib/db/client.ts',
    holders: ['globalForPrisma', 'adapter', 'pool', 'baseClient', 'prisma'],
    posture: 'no-tenant-data',
    why: 'The Prisma client, its pg pool and adapter, held on globalThis so every module graph and every hot reload share one — the per-org part is the GUC the extension sets inside each transaction, which is call-stack state, not this.',
  },
  {
    file: 'lib/db/serial-connection.ts',
    holders: ['serialized'],
    posture: 'no-tenant-data',
    why: 'A WeakSet of the pg clients whose `query` has already been wrapped to run one query at a time (#1438), so a client the pool hands out again is not wrapped twice. It holds the connection objects only, never a query or a row, and an entry goes when the pool drops the client.',
  },
  {
    file: 'lib/email/client.ts',
    holders: ['resendClient', 'startupWarningLogged'],
    posture: 'no-tenant-data',
    why: 'The mail transport handle and a warn-once latch.',
  },
  {
    file: 'lib/env.ts',
    holders: ['coreServerKeys', 'coreClientKeys'],
    posture: 'no-tenant-data',
    why: "The names of core's own env schema keys, derived once from the schemas so a fork's additions can be told apart.",
  },
  {
    file: 'lib/errors/handler.ts',
    holders: ['processedErrors'],
    posture: 'no-tenant-data',
    why: "A bounded set of error fingerprints already handled, so the handler cannot loop on itself; browser-only (initialised from a client component, `typeof window` guarded), so the process it is global to is one visitor's tab.",
  },
  {
    file: 'lib/i18n/registry.ts',
    holders: ['appLocales', 'appMessages', 'overrides', 'built', 'warnedMissing', 'appInit'],
    posture: 'no-tenant-data',
    why: 'The strings and languages an app registers from code (§138 t-1072), the catalogues built from them and the shipped `en` messages, and which missing-key warnings were logged, the same for every org. Which locale a request gets is resolved per request and never held here.',
  },
  {
    file: 'lib/admin/logs.ts',
    holders: ['tenancy'],
    posture: 'no-tenant-data',
    why: "The resolver `lib/tenancy/context.ts` registers so the buffer can stamp and filter without importing it — two functions, no org data of its own (§108 t-714). Module-local on purpose: each module graph that loads the tenancy module registers its own, and a stub registered in one graph cannot change another's. The store those resolvers read is one process-wide store on globalThis (the `lib/tenancy/context.ts` row, #1138).",
  },
  {
    file: 'lib/logging/index.ts',
    holders: ['logger'],
    posture: 'no-tenant-data',
    why: 'The logger instance itself; what it writes into the admin ring buffer is the `org-keyed` lib/admin/logs.ts row.',
  },
  {
    file: 'lib/logging/visitor-id.ts',
    holders: ['signingKeyPromise'],
    posture: 'no-tenant-data',
    why: 'The imported HMAC key for hashing visitor ids, derived once from an install-wide secret.',
  },
  {
    file: 'lib/orchestration/agents/platform-agents.ts',
    holders: ['registry', 'appInit', 'cachedHash'],
    posture: 'no-tenant-data',
    why: "Platform-agent definitions by slug, core and fork-registered, all from code; every org's instances of them are ordinary tenant rows the reconcile writes inside that org's scope (§116 t-724).",
  },
  {
    file: 'lib/orchestration/capabilities/registry.ts',
    holders: [
      'registered',
      'appCapabilities',
      'appRegistered',
      'appInitError',
      'warnedDivergentPairs',
      'appInit',
    ],
    posture: 'no-tenant-data',
    why: "Built-in and fork-registered capability classes plus the one-shot init latches; a capability's tenant-owned data is read per call, inside the caller's scope.",
  },
  {
    file: 'lib/orchestration/chat/context-builder.ts',
    holders: ['globalForContributors', 'contributors', 'appInit'],
    posture: 'no-tenant-data',
    why: 'Context contributors a fork registers from code, on globalThis because instrumentation.ts and the request path are separate module graphs; what a contributor returns is cached in the row-keyed entry above.',
  },
  {
    file: 'lib/orchestration/chat/guard-events.ts',
    holders: ['contributors', 'appInit'],
    posture: 'no-tenant-data',
    why: 'Guard-event contributors a fork registers from code.',
  },
  {
    file: 'lib/orchestration/chat/guard-floor.ts',
    holders: ['contributors', 'appInit'],
    posture: 'no-tenant-data',
    why: 'Guard-floor contributors a fork registers from code.',
  },
  {
    file: 'lib/orchestration/chat/tool-narrowing.ts',
    holders: ['narrowers', 'appInitFailed', 'appInit'],
    posture: 'no-tenant-data',
    why: "Tool narrowers a fork registers from code, and whether the fork init threw; what a narrower decides is worked out per turn, inside the caller's scope.",
  },
  {
    file: 'lib/orchestration/engine/executor-registry.ts',
    holders: ['registry'],
    posture: 'no-tenant-data',
    why: 'Step executors by step type, all registered from code.',
  },
  {
    file: 'lib/orchestration/engine/orchestration-engine.ts',
    holders: ['walkPositions'],
    posture: 'row-keyed',
    keyedBy: "the run's live ExecutionContext object",
    why: "A WeakMap from a run's live ExecutionContext to that run's walk position (step ids, counts) so its checkpoint can save it (t-966). The key is an object only that run holds, so no run in another org can be handed the entry, and it is collected with the run.",
  },
  {
    file: 'lib/orchestration/evaluations/case-hooks.ts',
    holders: ['hooksByAgent', 'initFailure', 'appInit'],
    posture: 'no-tenant-data',
    why: "Eval case hooks by agent slug, all registered from the fork's code, and the fork init's failure message once it has thrown; a hook's own state lives in its tables, not here.",
  },
  {
    file: 'lib/orchestration/evaluations/graders/registry.ts',
    holders: ['registry', 'appInit'],
    posture: 'no-tenant-data',
    why: 'Grader implementations by name, all registered from code.',
  },
  {
    file: 'lib/orchestration/http/allowlist.ts',
    holders: ['cachedAllowedHosts', 'cachedAllowedHostsRaw'],
    posture: 'no-tenant-data',
    why: 'The parsed outbound host allowlist with the raw env string it was parsed from, so a changed variable re-parses.',
  },
  {
    file: 'lib/orchestration/inbound/bootstrap.ts',
    holders: ['bootstrapped'],
    posture: 'no-tenant-data',
    why: 'A one-shot latch for registering the inbound adapters.',
  },
  {
    file: 'lib/orchestration/inbound/registry.ts',
    holders: ['adapters'],
    posture: 'no-tenant-data',
    why: 'Inbound channel adapters by name, registered from code; the org an inbound call belongs to comes from the row it names, not from here.',
  },
  {
    file: 'lib/orchestration/knowledge/parsers/dom-text.ts',
    holders: ['sharedWindow'],
    posture: 'no-tenant-data',
    why: 'One jsdom window reused as a host for DOMParser; each parse gets an independent Document, so no document content survives a call.',
  },
  {
    file: 'lib/orchestration/knowledge/parsers/pdf-parser.ts',
    holders: ['pdfParseModulePromise'],
    posture: 'no-tenant-data',
    why: 'The lazily imported pdf-parse module, held so the dynamic import happens once.',
  },
  {
    file: 'lib/orchestration/knowledge/resolveAgentDocumentAccess.ts',
    holders: ['accessContributors', 'appInit'],
    posture: 'no-tenant-data',
    why: 'Access contributors a fork registers from code; what they return is cached in the row-keyed entry above.',
  },
  {
    file: 'lib/orchestration/llm/provider-eligibility.ts',
    holders: ['appResolver', 'wiring'],
    posture: 'no-tenant-data',
    why: "A fork's eligibility resolver and the promise that wires it once.",
  },
  {
    file: 'lib/orchestration/llm/tokeniser.ts',
    holders: ['heuristic', 'openAiModern', 'openAiLegacy', 'anthropic', 'gemini', 'llama'],
    posture: 'no-tenant-data',
    why: 'Stateless tokeniser strategies, one instance each because constructing them is the only cost.',
  },
  {
    file: 'lib/orchestration/llm/provider-credentials.ts',
    holders: ['appResolver', 'registrationFailed', 'appInit'],
    posture: 'global-config',
    why: "The fork's one credential resolver and its init gate, registered from code. It holds no credential: a resolver is asked per call, in the caller's org context, and what it returns is cached by the provider manager under the credential's identity (§120 t-744).",
  },
  {
    file: 'lib/orchestration/maintenance/cron-secret.ts',
    holders: ['warned'],
    posture: 'no-tenant-data',
    why: 'Whether this process has already logged that a set CRON_SECRET is unusable (#1130). The secret is install configuration, not an org value, and the flag holds no part of it.',
  },
  {
    file: 'lib/orchestration/maintenance/app-jobs.ts',
    holders: ['jobs', 'appInit', 'clock'],
    posture: 'no-tenant-data',
    why: "A fork's registered maintenance jobs and the clock gating them; each job declares the scope it RUNS in (§108 t-711), which is the tenancy decision — these hold the registrations and each job NAME's last-run time, never a row.",
  },
  {
    file: 'lib/orchestration/maintenance/platform-jobs.ts',
    holders: ['clock'],
    posture: 'no-tenant-data',
    why: "The job clock: per job NAME, the last run and whether one is still in flight. It gates the sweep, and the sweep is what enters each org — so one clock covering every org is the tick's cadence, not a shared tenant value (§108 t-711).",
  },
  {
    file: 'lib/orchestration/maintenance/run-tick.ts',
    holders: ['tickRunning', 'currentTickToken'],
    posture: 'no-tenant-data',
    why: 'The overlap guard and its monotonic token, which are about this process running one sweep at a time rather than about whose rows the sweep touches.',
  },
  {
    file: 'lib/orchestration/mcp/resource-registry.ts',
    holders: ['appHandlers', 'appUriSchemes', 'appInit'],
    posture: 'no-tenant-data',
    why: 'Resource handlers and their URI schemes, registered from code by a fork.',
  },
  {
    file: 'lib/orchestration/outbound/bootstrap.ts',
    holders: ['bootstrapped'],
    posture: 'no-tenant-data',
    why: 'A one-shot latch for registering the outbound adapters.',
  },
  {
    file: 'lib/orchestration/outbound/registry.ts',
    holders: ['adapters'],
    posture: 'no-tenant-data',
    why: 'Outbound channel adapters by name, registered from code.',
  },
  {
    file: 'lib/orchestration/schemas/registry.ts',
    holders: ['REGISTRY'],
    posture: 'no-tenant-data',
    why: 'Zod schemas by name, registered from code.',
  },
  {
    file: 'lib/orchestration/tracing/noop-tracer.ts',
    holders: ['NOOP_SPAN', 'NOOP_TRACER'],
    posture: 'no-tenant-data',
    why: 'The do-nothing span and tracer, shared because they hold nothing at all.',
  },
  {
    file: 'lib/orchestration/tracing/registry.ts',
    holders: ['activeTracer'],
    posture: 'no-tenant-data',
    why: "The installed tracer, the no-op until a fork sets one; a span's attributes come from the call, not from here.",
  },
  {
    file: 'lib/orchestration/workflows/template-catalogue.ts',
    holders: ['BUILTIN_TEMPLATE_SLUGS'],
    posture: 'no-tenant-data',
    why: 'The built-in template slugs, built once at load from the code list: a lookup table, not a cache.',
  },
  {
    file: 'lib/privacy/erasure-hooks.ts',
    holders: ['globalForErasureHooks', 'hooks', 'appInit'],
    posture: 'no-tenant-data',
    why: 'Erasure cleanup callbacks a fork registers from code, on globalThis because instrumentation.ts and the request path are separate module graphs.',
  },
  {
    file: 'lib/privacy/adapters/registry.ts',
    holders: [
      'detectors',
      'replacedCore',
      'policyResolvers',
      'observers',
      'classifiers',
      'replacedCoreClassifiers',
      'mediaProcessors',
      'tokenStrategySlot',
      'coreInstalled',
      'coreFailure',
      'appInitFailure',
      'initRunning',
      'appInit',
    ],
    posture: 'no-tenant-data',
    why: "Privacy adapters registered from code, core's and the fork's (sensitivity classifiers and media processors included), plus the install latch, whether the init is on the stack, and the core and init failure messages. Per-call state (a token session's placeholder map, the privacy scope) is created per call and never held here; a persistent token strategy keeps its map in its own tables.",
  },
  {
    file: 'lib/privacy/media/documents.ts',
    holders: ['slots', 'waiting', 'lastJobId', 'entryOverride'],
    posture: 'no-tenant-data',
    why: "Core's document workers (§129 t-1261): up to two child processes holding only the parsing libraries, the reads waiting for one, a job counter, and the entry file tests may swap. A file's bytes go to a worker and its raw text comes back to the caller; the worker keeps nothing between files, so one org's document cannot reach another's read.",
  },
  {
    file: 'lib/privacy/media/ocr.ts',
    holders: ['slots', 'waiting', 'stuckStarts'],
    posture: 'no-tenant-data',
    why: "Core's OCR workers (§129 t-1258): up to two worker threads holding only the English model, the reads waiting for one, and a count of workers that never finished starting. An image is passed to a worker, its words returned to the caller and nothing kept: the engine runs LSTM only, which adapts nothing from one image to the next, so one org's image cannot shape another's read.",
  },
  {
    file: 'lib/privacy/sensitivity/classifier.ts',
    holders: ['compiled'],
    posture: 'no-tenant-data',
    why: "Core's phrase list compiled once, at first use, from code. The phrase patterns are not global, and each exclusion pattern is only used through replace(), which starts and ends at lastIndex 0, so no match state is shared between calls or tenants. What a call is classified as is returned, never kept here.",
  },
  {
    file: 'lib/privacy/pii/lexicon.ts',
    holders: ['FIRST_NAMES', 'SURNAMES'],
    posture: 'no-tenant-data',
    why: 'Lookup tables built once at load from the bundled public name lists (ONS, US Census); never written after.',
  },
  {
    file: 'lib/privacy/pii/rules.ts',
    holders: ['IPV4', 'DATE', 'ASSIGNED_SECRET', 'ASSIGNED_OTHER_SECRET', 'STATED_SECRET'],
    posture: 'no-tenant-data',
    why: 'Patterns compiled once from string parts; every match runs on a fresh copy (allMatches), so no lastIndex is shared between calls or tenants.',
  },
  {
    file: 'lib/privacy/pii/stream-restore.ts',
    holders: ['PENDING_TAIL'],
    posture: 'no-tenant-data',
    why: 'A non-global pattern compiled once from the placeholder format; exec() on it keeps no state between calls. Per-stream state lives on each StreamRestorer instance.',
  },
  {
    file: 'lib/privacy/subject-source-registry.ts',
    holders: ['registry', 'appInit'],
    posture: 'no-tenant-data',
    why: "A fork's subject-export dispositions, which say which MODELS a data subject's export reads; the rows themselves are read per request inside the caller's scope.",
  },
  {
    file: 'lib/db/owner-classification.ts',
    holders: ['appClassifications', 'appOwners', 'appInit'],
    posture: 'no-tenant-data',
    why: "A fork's owner classification of its own MODELS — which are personal and enforced — the same for every org; no row data.",
  },
  {
    file: 'lib/privacy/org-source-registry.ts',
    holders: ['registry', 'appInit'],
    posture: 'no-tenant-data',
    why: "A fork's org-export sources: which MODELS an org's export reads and the function that reads them, registered from code; the rows are read per export as the org being exported.",
  },
  {
    file: 'lib/db/drift-probes.ts',
    holders: ['appDriftProbes'],
    posture: 'no-tenant-data',
    why: 'Fork-registered drift probes, populated from code by `registerAppDriftProbe` and read by the CI drift check; the probes describe database objects, not rows.',
  },
  {
    file: 'lib/security/rate-limit-policy.ts',
    holders: ['effectivePolicyCache', 'appKeyResolvers', 'appRules'],
    posture: 'no-tenant-data',
    why: "The resolved policy table — core's rules plus a fork's — and the key resolvers that go with them, all derived from code rather than from rows.",
  },
  {
    file: 'lib/security/rate-limit-stores/redis.ts',
    holders: ['requestCounter'],
    posture: 'no-tenant-data',
    why: 'A monotonic counter for correlating Redis calls in the logs.',
  },
  {
    file: 'lib/security/headers.ts',
    holders: ['warnedOrigins'],
    posture: 'shared-by-decision',
    keyedBy: 'directive plus the rejected origin string',
    why: "Invalid origins already logged, so a bad value in a fork's stored frame-ancestors data warns once per process instead of on every request. One org's value can be in it, but it is never returned to any caller: sharing it only means two orgs storing the same invalid origin get one warning between them. Revisit if anything starts reading it for more than that.",
  },
  {
    file: 'lib/security/ip.ts',
    holders: ['cachedSelfCallIpKey'],
    posture: 'no-tenant-data',
    why: 'The HMAC key for signing a server self-call’s visitor IP (#967), derived once from the install-wide BETTER_AUTH_SECRET and kept beside the secret it came from.',
  },
  {
    file: 'lib/security/safe-dispatcher.ts',
    holders: ['defaultDispatcher'],
    posture: 'no-tenant-data',
    why: 'One undici Agent for the outbound fetches a customer org chooses; it holds sockets keyed by origin and no row of any org, and every new connection is checked against what its host resolved to.',
  },
  {
    file: 'lib/storage/client.ts',
    holders: ['storageClient', 'unboundClient', 'initWarningLogged'],
    posture: 'no-tenant-data',
    why: 'The configured storage provider handle, the same handle behind the guard that refuses every key under the reserved `orgs/` root, and a warn-once latch. The org-bound client `getStorageClient({ orgId })` returns (§109 t-736) is built per call and never stored, so nothing here holds an org.',
  },
  {
    file: 'lib/tenancy/classification.ts',
    holders: ['rosters'],
    posture: 'no-tenant-data',
    why: 'A WeakMap from a Prisma client object to the tenant-owned model roster derived from its runtime data model, so the derivation happens once per client.',
  },
  {
    file: 'lib/tenancy/classification.ts',
    holders: ['appRegistrations', 'clashedModels', 'appInit', 'exemptionsWarned'],
    posture: 'no-tenant-data',
    why: "A fork's tenancy classification of its own MODELS (t-983) — which class each is in, which tier said so, which clashed — registered from code and the same for every org, plus a warn-once latch; no row data.",
  },
  {
    file: 'lib/billing/plans.ts',
    holders: ['plans', 'fallbackKey', 'appInit'],
    posture: 'no-tenant-data',
    why: 'The billing plans and fallback plan an app registers from code (§139 t-1093), the same for every org. Which plan an org is on is its subscription row, read on every call and never held here.',
  },
  {
    file: 'lib/billing/ai-charging.ts',
    holders: ['state'],
    posture: 'no-tenant-data',
    why: 'How the app charges for AI use and the pricing rules it registers from code (§144 t-1215), the same for every org. Which org a call is priced for is passed on each call, never held here.',
  },
  {
    file: 'lib/billing/currency.ts',
    holders: ['known'],
    posture: 'no-tenant-data',
    why: "The runtime's list of ISO 4217 currency codes (§144 t-1215), built once from Intl; the same for every org.",
  },
  {
    file: 'lib/billing/price-book.ts',
    holders: ['parsedVersions'],
    posture: 'global-config',
    why: 'Parsed published price book versions by id (§144 t-1215). PriceBookVersion is global config with no orgId, and a published version never changes (a database trigger refuses it), so one process-wide copy is the whole truth. An org’s terms are read on every call and never held here.',
  },
  {
    file: 'lib/billing/provider.ts',
    holders: ['providers'],
    posture: 'no-tenant-data',
    why: 'The payment providers an app registers from code (§139 t-1094), the same for every org: a key and a factory, no row data.',
  },
  {
    file: 'lib/billing/config.ts',
    holders: ['built'],
    posture: 'no-tenant-data',
    why: 'The one payment provider in use, built once from BILLING_PROVIDER and its keys (§139 t-1094): an API client the same for every org. Which org a call is for is passed on each call, never held here.',
  },
  {
    file: 'lib/tenancy/entitlements.ts',
    holders: ['switches', 'meters', 'budgetWindow', 'appInit'],
    posture: 'no-tenant-data',
    why: 'The entitlement switches, meters and org budget window function an app registers from code (§135 t-1033, t-1035; t-1150), the same for every org. Which switches an org has, its meter limits, its counts and its budget window are worked out on every call and never held here.',
  },
  {
    file: 'lib/problem-log/registry.ts',
    holders: ['areas', 'codes', 'relatedKinds', 'settings', 'initFailed', 'appInit', 'warned'],
    posture: 'no-tenant-data',
    why: 'The problem areas, codes, related kinds and settings an app registers from code (t-1269), the same for every org, and which unregistered codes have been logged as such.',
  },
  {
    file: 'lib/tenancy/subdomain-names.ts',
    holders: ['checks', 'appInit', 'warnedAppEntries'],
    posture: 'no-tenant-data',
    why: 'The subdomain name checks an app registers from code (§140 t-1136), the same for every org, and which of the app’s own reserved entries have been logged as invalid. Which org is claiming is passed on each call, never held here.',
  },
  {
    file: 'lib/tenancy/org-created-hooks.ts',
    holders: ['hooks', 'appInit'],
    posture: 'no-tenant-data',
    why: 'The org-created hooks an app registers from code (§134 t-1061), the same for every org. Which hooks an org is still owed is in its own `settings` row, read on every run and never held here.',
  },
  {
    file: 'lib/orchestration/model-lifecycle/app-pins.ts',
    holders: ['reporter', 'check', 'mover', 'initFailed', 'appInit'],
    posture: 'no-tenant-data',
    why: "The model-pin reporter, move check and mover an app registers from code (§136 t-1067, t-1088), the same for every org, and whether its init failed. Each org's pins are asked for, and moved, inside that org's scope on every call and never held here.",
  },
  {
    file: 'lib/tenancy/signup-org.ts',
    holders: ['resolver', 'appInit'],
    posture: 'no-tenant-data',
    why: 'The signup-org resolver an app registers from code (§134 t-1062), the same for every org. Where each signup lands is decided per signup and written to its own user row, never held here.',
  },
  {
    file: 'lib/tenancy/resolver.ts',
    holders: ['resolver'],
    posture: 'no-tenant-data',
    why: "A fork's request-to-org resolver — the seam that DECIDES an org per request, holding no org itself.",
  },
  {
    file: 'lib/waitlist/config.ts',
    holders: ['cache'],
    posture: 'no-tenant-data',
    why: "The fork's waitlist config, validated once: a constant from code, the same for every org.",
  },
];

/** Postures that mean the holder can carry tenant-derived values. */
export const TENANT_TOUCHING_POSTURES: readonly TenancyPosture[] = [
  'row-keyed',
  'org-keyed',
  'shared-by-decision',
  'mixes-orgs',
];
