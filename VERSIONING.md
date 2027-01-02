# Versioning

The versioning contract for the Sunrise **platform** — what each release number
commits to, what's covered, and what isn't.

**Audience:** Sunrise maintainers cutting releases, and fork authors deciding
whether an upstream upgrade is safe to merge. Cutting a release: see
[`CONTRIBUTING.md` → "Cutting a release"](./CONTRIBUTING.md#cutting-a-release).
Tracking the version inside a fork: see
[`CUSTOMIZATION.md` → "Tracking your Sunrise version"](./CUSTOMIZATION.md#8-tracking-your-sunrise-version).

---

## Status

Sunrise is currently **`0.x` (alpha)**. The strict [SemVer](https://semver.org/)
contract described below activates at `1.0.0`; during `0.x`, forks should expect
real merge work between any two releases. See
[SemVer §4](https://semver.org/#spec-item-4) for why that's allowed.

The current version of the platform lives in
[`lib/sunrise-version.ts`](./lib/sunrise-version.ts) as
`SUNRISE_VERSION`. Forks **do not** edit that file (see the
"Tracking the version in a fork" section below).

---

## What is Sunrise's version?

A fork has **two versions**, deliberately separate:

| Version           | Source of truth                                      | Exposed as a typed import via         | Owned by | What it means                                              |
| ----------------- | ---------------------------------------------------- | ------------------------------------- | -------- | ---------------------------------------------------------- |
| `version`         | `package.json`                                       | [`APP_VERSION`](./lib/app-version.ts) | The fork | The fork's app version (your product)                      |
| `SUNRISE_VERSION` | [`lib/sunrise-version.ts`](./lib/sunrise-version.ts) | (the file itself)                     | Sunrise  | The upstream platform version this checkout corresponds to |

`APP_VERSION` imports `package.json` directly at module load — it is not
derived from `process.env.npm_package_version`, which is unset under common
production launchers (Docker `CMD ["node", ...]`, Next.js standalone, PM2,
some serverless runtimes). The two constants `APP_VERSION` and
`SUNRISE_VERSION` are the canonical import sites; server-side code should
read these rather than reaching into `package.json` or hard-coding a literal.

**Where each is surfaced, and why they differ.** `version` is on the public
`/api/health` endpoint — it is the fork's own number, means nothing outside that
fork, and container health checks and deploy scripts read it. `SUNRISE_VERSION`
is **not**: it is served from `GET /api/v1/admin/stats` as
`system.sunriseVersion`, behind `withAdminAuth`, and rendered on
`/admin/overview`.

It used to be on the health payload too, which meant the release a deployment
ran was disclosed to any anonymous caller — naming the published issues to try,
across every Sunrise-derived deployment rather than just one — while the
operator who needed it had no way to read it from the product at all. #531
inverted that: the operator can see it; a stranger cannot.

**Why two?** Because if `SUNRISE_VERSION` were derived from
`package.json.version`, Sunrise's version would silently follow whatever the
fork sets — making _"which Sunrise are you on?"_ unanswerable. The two files
are deliberate siblings: `lib/sunrise-version.ts` is Sunrise-owned (forks
never edit it, upstream merges keep it current); `lib/app-version.ts` is
fork-owned-by-reference (its body imports `package.json`, which the fork
edits on every app release).

---

## Public-surface contract (tight definition)

Every release decision ("is this MAJOR or MINOR?") collapses to _"did the public
surface change, and how?"_ This list **is** the public surface; nothing else is
covered by the version contract.

### Covered

- **Named seams** — **every fork-owned scaffold in `lib/app/`**, plus the seams
  that live outside that directory. A fork fills a config scaffold exactly as it
  fills a registry, and a breaking change to either costs it the same merge, so
  both are covered. This list used to read "the registry-based extension
  points", which named seven of them and left every fork's `brand.ts`,
  `public-nav.ts` and `emails.ts` edits owed no announcement (#732).

  The `lib/app/` half below has its **paths** checked against the directory by
  `tests/unit/versioning-seam-coverage.test.ts`, in both directions — a file
  with no row, and a row with no file. The `→ export` beside each path is
  **not** checked and can go stale on a rename: this list carried
  `registerAppDriftProbe()` for the seam whose export is
  `registerAppDriftProbes()`. It
  classifies by exclusion — anything in `lib/app/` that is not a dotfile, a
  `.d.ts` or a `.md` is a scaffold and must be named here, whatever its
  extension — and a subdirectory counts as one scaffold, named with a trailing
  slash. The seams outside `lib/app/` are hand-maintained, because nothing
  derives them.

  Fork-owned scaffolds in `lib/app/` — a fork edits these, upstream ships them
  empty (or, for `surface.ts`, as a default it may replace):
  - `lib/app/account-sections.ts` → `initAppAccountSections()` — account-page section registry
  - `lib/app/admin-banners.ts` → `appAdminBanners` — strips across the top of every admin page (type: `AdminBanner` in `lib/admin-banners/types.ts`; a `render()` that throws or rejects is logged and left out)
  - `lib/app/admin-landing.ts` → `appOrgAdminLandingRoute` — where an org admin lands at `/admin` (checked by `orgAdminLandingProblem()` in `lib/auth/admin-landing.ts`)
  - `lib/app/admin-breadcrumbs.ts` → `appSegmentLabels` — names for the fork's admin URL segments in the breadcrumb and page title
  - `lib/app/admin-nav.ts` → `initAppNav()` — admin nav registry (`registerNavSection()`; the app's regrouping of the sidebar, `registerNavArrangement()` with `NavArrangement`, `NavArrangementGroup` and `NavArrangementSubgroup`, and `omit` to leave a core page out, in `lib/admin-nav/registry.ts`)
  - `lib/app/admin-tier.ts` → `initAppOrgTierAdminPages()` — the fork's org-tier admin pages, and the core sections it keeps platform-only (primitives: `registerOrgTierAdminPage()` and its `{ tier }` option, `registerAdminTier()` and `closeCoreOrgTierSection()` in `lib/auth/admin-tier.ts`)
  - `lib/app/admin-tier-routes.ts` → `APP_ORG_TIER_ADMIN_ROUTES` — the fork's org-tier admin API routes and wrappers, as `path#NAME`, read by the roster test
  - `lib/app/agent-fields.ts` → `appAgentFields` — extra `AiAgent` config fields
  - `lib/app/api-key-scopes.ts` → `APP_API_KEY_SCOPES` — extra mintable API-key scopes
  - `lib/app/auth-landing.ts` → `appAuthLandingRoute` / `appAuthLandingLabel` — where sign-in lands
  - `lib/app/authorization.ts` → `initAppAuthorizationPolicy()` — the authorization policy: who administers, and over whose data (primitives: `registerAuthorizationPolicy()` / `DEFAULT_AUTHORIZATION_POLICY` in `lib/auth/authorization.ts`)
  - `lib/app/billing.ts` → `initAppBilling()` — the app's billing plans and its fallback plan (§139 t-1093; primitives: `registerPlan()`, `PlanDefinition`, `RegisteredPlan`, `setFallbackPlan()`, `registeredPlans()`, `planOf()`, `fallbackPlan()`, `billingPlansFailed()` and `billingPlansEnabled()` in `lib/billing/plans.ts`; `applyPlan()` and `PlanApplied` in `lib/billing/apply-plan.ts`; `assignPlan()`, `loadOrgSubscription()`, `billingLockKey()`, `OrgSubscriptionView` and `BillingPlanError` in `lib/billing/subscriptions.ts`; `updateOrgQuotas()` in `lib/tenancy/org-settings.ts`; and `GET` / `PATCH /api/v1/admin/orgs/[id]/plan` with its 409 `details.reason` values `billing_off` and `provider_managed`). The same seam registers an app's own payment provider (§139 t-1094; primitives: `registerBillingProvider()`, `BillingProviderRegistration`, the `BillingProvider` interface with `BillingEvent` and `ProviderSubscription`, `BillingSignatureError`, `BillingPriceMissingError` and `BillingCustomerMissingError` in `lib/billing/provider.ts`; `billingProviderState()`, `billingEnabled()` and `billingProvider()` in `lib/billing/config.ts`). A plan's metered items and their overage rule (§139 t-1097; primitives: `PlanDefinition.meteredItems` and `RegisteredPlan.meteredItems`; `MeteredItemDefinition`, `MeteredItem`, `OverageRule` (`warn`, `soft_cap`, `hard_cap`), `AI_SPEND_METER_KEY` (`ai_spend_cents`), `DEFAULT_WARN_AT_PERCENT`, `setUsageNoticeHandler()`, `UsageNotice` and `UsageNoticeHandler` in `lib/billing/overage.ts`; `countMeterWithin()` in `lib/tenancy/meters.ts`). Tax at checkout (t-1210; primitives: `setBillingTax()`, `BillingTaxDefinition`, `BillingTaxMode`, `TaxInstruction` and `BillingTaxCapability` in `lib/billing/tax.ts`; `billingTaxMode()` in `lib/billing/plans.ts`; `BillingCapabilities`, `BillingProvider.capabilities`, the `tax` input of `BillingProvider.createCheckout` and `BillingProviderRegistration.tax` in `lib/billing/provider.ts`; and checkout's 409 `details.reason` value `tax_unsupported`). Selling a pack (§144 t-1217; primitives: `BillingCapabilities.oneOffCheckout`, `.refundEvents` and `.chargeWithoutCustomer`, `BillingProvider.createPackCheckout` with `PackCheckoutInput`, `BillingProvider.fetchPayment` with `ProviderPayment`, `BillingEvent`'s `payment_changed` kind and `paymentRef`, and `BillingProviderRegistration.oneOffCheckout` in `lib/billing/provider.ts`; `billingProviderOneOffCheckout()` in `lib/billing/config.ts`; `POST /api/v1/orgs/[id]/billing/packs/checkout` with its 409 `details.reason` values `provider_cannot` and `checkout_open`). Automatic top-up (§144 t-1218; primitives: `BillingProvider.chargeForPack` with `ChargeForPackInput` and `ChargeForPackAnswer`, and `BillingProviderRegistration.chargeWithoutCustomer` in `lib/billing/provider.ts`; `billingProviderChargesWithoutCustomer()` in `lib/billing/config.ts`; `GET` / `PUT` / `DELETE /api/v1/orgs/[id]/billing/top-up` with its 409 `details.reason` values `provider_cannot` and `terms_changed`; the `TopUpConsent` model). Who may commit an org to paying (§144 t-1225; primitives: `setWhoMayBuy()`, `WhoMayBuy`, `BillingBuyer` and `ownerMayBuy` in `lib/billing/buyers.ts`). How long an erased org's financial records are kept (§144 t-1230; primitives: `setFinancialRecordRetention()`, `FinancialRecordRetentionDefinition`, `DEFAULT_FINANCIAL_RECORD_RETENTION_YEARS` and `MAX_FINANCIAL_RECORD_RETENTION_YEARS` in `lib/billing/retention.ts`; `financialRecordRetentionYears()` in `lib/billing/plans.ts`)
  - `lib/app/bootstrap.ts` → `initApp()` — the app boot hook, awaited by `instrumentation.ts`
  - `lib/app/brand.ts` → `appBrandName` / `appBrandLegalName` / `appBrandDescription` — brand overrides
  - `lib/app/capabilities.ts` → `initAppCapabilities()` — capability registry (`registerAppCapability()`)
  - `lib/app/capability-seed-pairs.ts` → `APP_CAPABILITY_PAIRS` / `APP_UNCHECKED_SEEDS` — which class goes with each slug the fork's capability seeds write, and which of its seeds the parity test cannot run, read by that test
  - `lib/app/ci.ts` → `appCoverageExclusions` / `appAlwaysRunTests` / `appOwnerlessSurfaceExceptions` — the fork's own coverage exclusions, whole-tree always-run tests, and files allowed to read an ownerless-capable model outside the access helpers
  - `lib/app/config-health.ts` → `appConfigHealthChecks` — the fork's own config-health checks, run after Sunrise's (type: `ConfigHealthCheck` in `lib/config-health/types.ts`)
  - `lib/app/context-contributors.ts` → `initAppContextContributors()` — chat context contributors (primitive: `registerContextContributor()` in `lib/orchestration/chat/context-builder.ts`)
  - `lib/app/credential-paths.ts` → `appCredentialPaths` — route patterns whose dynamic segments are credentials, collapsed to `[param]` in every logged, reported and analytics path (read by `collapseDynamicSegments()` in `lib/logging/redact-path.ts`)
  - `lib/app/csp.ts` → `appFrameSrc` / `appScriptSrc` / `appConnectSrc` / `appMediaSrc` — extra CSP `frame-src`, `script-src`, `connect-src` and `media-src` origins
  - `lib/app/frame-ancestors.ts` → `resolveAppFrameAncestors()` — the sites allowed to frame this request's page, per request (read by `proxy.ts`, applied by `setSecurityHeaders()`)
  - `lib/app/frameable-paths.json` — path prefixes `next.config.js` leaves out of its blanket `X-Frame-Options: DENY`, so the proxy decides framing for them
  - `lib/app/data-export.ts` → `initAppSubjectSources()` / `collectAppSubjectData()` — Art. 15 export sources
  - `lib/app/db-drift.ts` → `registerAppDriftProbes()` — drift-probe registry (primitives in `lib/db/drift-probes.ts`)
  - `lib/app/emails.ts` → `emailOverrides` — transactional-email template overrides
  - `lib/app/access-explainer.ts` → `initAppAccessExplainer()` — the words and grouping the access explainer shows for an app (§143; primitives: `registerAccessArea()`, `registerPlatformOnlySurface()`, `setAccessSectionAudience()`, `registerAccessSection()`, `setAccessPermission()`, `registerAccessPermission()`, `ACCESS_EXPLAINER_SECTIONS`, `ACCESS_AUDIENCES`, `ACCESS_PERMISSION_ROLES`, `CORE_ACCESS_PERMISSIONS` and their definition types in `lib/auth/access-explainer-registry.ts`; `buildAccessExplainer()`, `accessAudienceOf()` and the `AccessExplainer` view types in `lib/auth/access-explainer.ts`; `GET /api/v1/admin/access`; and `label` / `description` on `NamedAdminTierDefinition` with `AdminText` from `lib/auth/admin-tier.ts`)
  - `lib/app/access-explainer-view.ts` → `appAccessExplainerView` — the app's own view of `/admin/access`, drawn from the loaded response (type: `AccessExplainerViewComponent` / `AccessExplainerViewProps` in `components/admin/access-explainer/access-explainer-view.tsx`)
  - `lib/app/entitlements.ts` → `initAppEntitlements()` — the switches an org can have, set per org by platform staff (primitives: `registerEntitlementSwitch()`, `loadOrgSwitches()`, `orgHasSwitch()`, `resolveOrgSwitches()`, `setOrgSwitches()` and `entitlementSwitchesFailed()` in `lib/tenancy/entitlements.ts`; the stored slice's `readOrgEntitlements()` and `loadOrgEntitlements()` in `lib/tenancy/org-settings.ts`, whose writer is internal; and `mayChangeOrgCommercialSettings()` in `lib/tenancy/shared-settings.ts`, the install-org rule a fork's own writer asks); and the meters it registers there (§135 t-1035: `registerMeter()`, `MeterDefinition`, `MeterPeriod`, `MeterWindow` and `registeredMeters()` in `lib/tenancy/entitlements.ts`; `checkMeterQuota()`, `MeterQuotaCheck`, `meterLimitMessage()`, `METER_LIMIT_REASON`, `SEATS_METER_KEY`, `countSeats()`, `refuseOverSeatsLimit()`, `allMeters()` and `loadOrgMeterUsage()` in `lib/tenancy/meters.ts`; `writeOrgMeterLimits()`, `readOrgMeterLimits()` and `loadOrgMeterLimits()` in `lib/tenancy/org-settings.ts`, stored at `Org.settings.quotas.meters`)
  - `lib/app/robots.ts` → `appDisallowedPaths` — paths added to robots.txt's `Disallow` list after Sunrise's (`/` alone and non-paths dropped)
  - `lib/app/sitemap.ts` → `appSitemapEntries()` — the app's own pages, awaited and appended to the sitemap after Sunrise's; a throw or rejection is logged and leaves Sunrise's pages (type: `AppSitemapEntry` in `lib/seo/sitemap-entry.ts`)
  - `lib/app/problem-log.ts` → `initAppProblemLog()` — the app's areas, codes and messages in each org's problem log, how long entries are kept and how many an org may gain in an hour (t-1269; primitives: `registerProblemArea()`, `configureProblemLog()` and `listProblemAreas()` in `lib/problem-log/registry.ts`; `listProblems()` in `lib/problem-log/read.ts` for a page of the app's own; `recordFailure()`'s `problem` option)
  - `lib/app/subdomains.ts` → `appReservedSubdomains` and `initAppSubdomains()` — the names an app keeps from every org, and its check on each name an org claims (§140 t-1136; primitives: `registerSubdomainNameCheck()`, `SubdomainNameCheck` and `SubdomainNameVerdict` (`allow`, `hold`, `refuse`; a throw or any other answer is `hold`) in `lib/tenancy/subdomain-names.ts`). The platform's own reserved list is not covered: changing it is a PATCH
  - `lib/app/messages.ts` → `initAppMessages()` and `AppMessages` — an app's own strings, its languages and its replacements for platform strings (§138 t-1072; primitives: `registerAppMessages()`, `registerAppLocale()`, `overridePlatformMessages()`, `appLocaleTags()`, `catalogueFor()` and `APP_MESSAGE_NAMESPACES` in `lib/i18n/registry.ts`; `messagesFor()` and `Messages` in `lib/i18n/catalogue.ts`; `supportedLocales()` in `lib/i18n/locales.ts`; and the reservation of the `app` and `framework` catalogue namespaces for downstream tiers)
  - `lib/app/env.ts` → `appEnvSchema` — app env registry
  - `lib/app/erasure.ts` → `initAppErasureHooks()` — Art. 17 erasure cleanup hooks and stale-writer declarations (primitives: `registerErasureCleanupHook()`, `registerStaleWriter()` and `registerScrubbedColumns()` in `lib/privacy/erasure-hooks.ts`)
  - `lib/app/eslint.config.mjs` — the fork's own ESLint tier config, spread into the root config
  - `lib/app/evaluations.ts` → `initAppGraders()` — evaluation grader registry
  - `lib/app/evaluations.ts` → `initAppEvalCaseHooks()` — per-agent eval case hooks (`registerEvalCaseHooks`)
  - `lib/app/footer.ts` → `footerCopyright` — footer copyright line: text, or text and links (types `FooterCopyright`, `FooterCopyrightPart` and `FooterLinkPart` in `lib/footer/copyright.ts`)
  - `lib/app/guard-event-contributors.ts` → `initAppGuardEventContributors()` — output-guard event contributors
  - `lib/app/guard-floor-contributors.ts` → `initAppGuardFloorContributors()` — output-guard floor contributors
  - `lib/app/tool-narrowers.ts` → `initAppToolNarrowers()` — which of an agent's tools each person is offered in chat (primitives: `registerToolNarrower()`, `ToolNarrower` and `ToolNarrowingRequest` in `lib/orchestration/chat/tool-narrowing.ts`, exported from `@/lib/orchestration/chat`; narrow-only, and a throwing narrower or init offers no tools)
  - `lib/app/jobs.ts` → `initAppJobs()` — maintenance-tick job registry
  - `lib/app/knowledge-access-contributors.ts` → `initAppKnowledgeAccessContributors()` — knowledge document access
  - `lib/app/llm-providers.ts` → `registerAppProviderEligibility()` — provider-eligibility seam (primitive: `registerProviderEligibility()`, resolved through `lib/orchestration/llm/provider-eligibility.ts`)
  - `lib/app/mcp-resources.ts` → `initAppMcpResources()` — MCP resource-type registry
  - `lib/app/tenancy-classification.ts` → `initAppTenancyClassification()` — a fork's own models in the tenancy classification: system, shared settings or user-owned (primitive: `registerAppTenancyClassification()` in `lib/tenancy/classification.ts`)
  - `lib/app/owner-classification.ts` → `initAppOwnerClassification()` — a fork's own models in the owner classification: personal (and enforced by the owner layer) or not (primitive: `registerAppOwnerClassification()` in `lib/db/owner-classification.ts`)
  - `lib/app/org-export.ts` → `initAppOrgSources()` — a fork's own tables in the org export (primitive: `registerAppOrgSources()` in `lib/privacy/org-source-registry.ts`)
  - `lib/app/platform-agents.ts` → `initAppPlatformAgents()` — platform agents every org gets an instance of (primitive: `registerPlatformAgent()` in `lib/orchestration/agents/platform-agents.ts`)
  - `lib/app/privacy-adapters.ts` → `initAppPrivacyAdapters()` — the LLM privacy layer's adapters: detectors, the token strategy, policy resolvers, observers, sensitivity classifiers and media processors (primitives: `registerPrivacyDetector()` / `registerPrivacyTokenStrategy()` / `registerPrivacyPolicyResolver()` / `registerPrivacyObserver()` / `registerSensitivityClassifier()` / `registerMediaProcessor()` in `lib/privacy/adapters/registry.ts`, the last §129 t-1257 with the `MediaProcessor` contract and its result types (`MediaReadResult`, `MediaWord`, `MediaBox`, `MEDIA_UNREADABLE_REASONS`); contracts in `lib/privacy/adapters/types.ts`; the configured HTTP detector `createHttpPrivacyDetector()` and `HttpPrivacyDetectorConfig` in `lib/privacy/adapters/http-detector.ts`, §128. Registration rule: an adapter's `jurisdiction` is normalised to an upper-cased short code and an invalid one throws; an `external` adapter runs only for an org that approved it — `isPrivacyServiceApproved()` / `permitsPrivacyService()` in `lib/orchestration/llm/org-provider-policy.ts`, stored as `Org.settings.providers.privacyServices`; the conformance kit an app runs against its own detector, test code only: `checkPrivacyDetector()`, `assertPrivacyDetectorConforms()`, `scorePrivacyDetectorOnCorpus()`, `CONFORMANCE_CHECKS`, `CONFORMANCE_PROBES`, `ASTRAL_PREFIX` and their types in `lib/privacy/adapters/conformance.ts`, §128 t-1249. The copy-in recipes under `.context/privacy/recipes/` are documentation an app copies, not covered)
  - `lib/app/provider-credentials.ts` → `initAppProviderCredentials()` — where a provider row's API key comes from, per org (primitive: `registerProviderCredentialResolver()` in `lib/orchestration/llm/provider-credentials.ts`)
  - `lib/app/protected-nav.ts` → `protectedNavItems` — authenticated-area nav
  - `lib/app/protected-routes.ts` → `appProtectedRoutes` — extra route prefixes the proxy protects
  - `lib/app/public-nav.ts` → `publicNavItems` / `footerNavItems` / `footerLegalItems` — public nav and footer
  - `lib/app/rate-limit.ts` → `registerAppRateLimits()` — rate-limit registry (`registerRateLimitTier()` / `registerRateLimitRule()` / `registerRateLimitKeyResolver()`). The per-org request counter (`quotas.requestsPerMinute`, `lib/security/org-request-cap.ts`) runs outside this registry, and `'org'` stays free as a custom key name
  - `lib/app/sealed-stores.ts` → `initAppSealedStores()` — where an app keeps sealed secrets, so `npm run secrets:reseal` can move them onto a new master key (primitive: `registerSealedStore()` and the `SealedStore` contract in `lib/security/sealed-stores.ts`)
  - `lib/app/tenant-resolver.ts` → `registerAppTenantResolver()` — the proxy's tenant resolver (primitive: `registerTenantResolver()` in `lib/tenancy/resolver.ts`; Web-standard only)
  - `lib/app/reserved-tiers.ts` → `occupiedTiers` — which reserved namespace tiers this fork occupies
  - `lib/app/own-modules.ts` → `appOwnModules` — a leaf fork's own `lib/app/` modules, which the seam-coverage guards then skip
  - `lib/app/surface.ts` → `classifySurface()` / `DEFAULT_SURFACE` — per-surface theming classifier
  - `lib/app/user-created.ts` → `initAppUserCreatedHooks()` — post-signup hook registry
  - `lib/app/org-created.ts` → `initAppOrgCreatedHooks()` — setup run for every new org, however it was made, retried until it succeeds (§134 t-1061; primitives: `registerOrgCreatedHook()`, `OrgCreatedHook`, `OrgCreatedContext`, `OrgCreatedSource`, `ORG_CREATED_HOOK_TIMEOUT_MS`, `ORG_CREATED_RUN_BUDGET_MS`, `ORG_CREATED_LEASE_MS`, `ORG_CREATED_JOB_BUDGET_MS`, `ORG_CREATED_JOB_BATCH` and `retryOwedOrgCreatedHooks()` in `lib/tenancy/org-created-hooks.ts`, and `createOrg()`'s `source` in `lib/tenancy/lifecycle.ts`)
  - `lib/app/signup-org.ts` → `initAppSignupOrgResolver()` — where a self-serve signup lands at `multi`, asked before its membership is written; default an org of their own as OWNER (§134 t-1062; primitives: `registerSignupOrgResolver()`, `hasSignupOrgResolver()`, `SignupOrgResolver`, `SignupOrgRequest`, `SignupOrgAnswer`, `SIGNUP_ORG_RESOLVER_TIMEOUT_MS`, `SIGNUP_ORG_ABANDONED_AFTER_MS`, `SIGNUP_ORG_SWEEP_BATCH` and `sweepAbandonedSignupOrgs()` in `lib/tenancy/signup-org.ts`; `ORG_AWAITING_FOUNDER_KEY` in `lib/tenancy/org-settings.ts`; and `writeNewUserMemberships()` now answering `{ founded }` in `lib/tenancy/membership.ts`)
  - `lib/app/model-pins.ts` → `initAppModelPins()` — the models an app names in its own code and tables, reported per org into a model's uses and the move's preview, a check that can refuse a model move before anything is written, and a mover that moves the app's pins inside each org's transaction of the move; fails closed (§136 t-1067, t-1088; primitives: `registerModelPinReporter()`, `registerModelMoveCheck()`, `registerModelPinMover()`, `AppModelPinMover`, `AppModelPinMoveRequest`, `AppModelPinMoveAnswer`, `AppModelPinLeft`, `APP_MODEL_PIN_MOVE_TIMEOUT_MS`, `AppModelPinReporter`, `AppModelPinQuery`, `AppModelPin`, `AppModelMoveCheck`, `AppModelMoveCheckRequest`, `AppModelMoveCheckAnswer`, `AppModelMovePhase`, `ReportedAppModelPin`, `AppPinModel`, `APP_MODEL_PIN_REPORT_TIMEOUT_MS`, `APP_MODEL_PIN_REPORT_BUDGET_MS` and `APP_MODEL_MOVE_CHECK_TIMEOUT_MS` in `lib/orchestration/model-lifecycle/app-pins.ts`)
  - `lib/app/welcome.ts` → `appWelcomeRoute` — where an OWNER or ADMIN of an org whose onboarding is unfinished lands after sign-in, instead of the landing route (§134 t-1063; primitives: `isOrgOnboarded()`, `markOrgOnboarded()` and `MarkOrgOnboardedResult` in `lib/tenancy/onboarding.ts`; `AUTH_WELCOME_ROUTE` in `lib/auth-landing/route.ts`; `ORG_AWAITING_ONBOARDING_KEY` and `readOrgOnboarded()` in `lib/tenancy/org-settings.ts`)
  - `lib/app/waitlist-config.ts` → `waitlistConfig` — whether the app has a waitlist, and its fields, lists, consent version and `screen()` (type: `WaitlistConfig` in `lib/waitlist/config.ts`)

  Outside `lib/app/` — **hand-maintained, so check it against the tree rather
  than trusting it.** The guard cannot derive this half, and a short list here
  is the same broken promise #732 was about:
  - erasure-hook registry (`lib/privacy/erasure-hooks.ts`)
  - tenancy seam (`TENANCY_MODE` + `lib/db/client.ts`, whose exported client
    is the base client through `withTenancy()` in `lib/db/tenancy-extension.ts`
    — `orgId` stamped on every tenant-owned create, every operation scoped by
    `set_config` at `multi`; the tenant context `lib/tenancy/context.ts`
    — `getTenantContext` / `requireTenantContext` / `requireOrgId` /
    `runAsOrg` / `runAsSystem` / `runAsCredentialLookup` / `forEachOrg`, and
    its `'support'` source with the `support` field (`SupportEntry`: the grant
    a support session entered under, §121 t-824) —
    the subject context `lib/auth/subject-context.ts` —
    `runAsSubject` / `getSubjectReadScope` / `runAcrossOwners` — the owner
    classification `lib/db/owner-classification.ts`
    (`OWNER_CLASSIFICATION` / `ownerClassificationOf` / `personalModels` /
    `enforcedModels`, and an entry's `enforced` flag) — and the owner
    chokepoint `lib/db/owner-extension.ts` over the tenancy client
    (`withOwnerChecks()`, and `OwnerReadRefusedError`, the error a refused
    read throws and `handleAPIError` answers as a 404) —
    plus the `x-sunrise-org` request-header contract between `proxy.ts` and
    the guards; and the operator surface that turns the capability on —
    `MIGRATE_DATABASE_URL`, `db:tenancy:enable|disable|role`,
    `orgIsolationPolicySql()` in `lib/tenancy/isolation.ts` — with the
    classification allowlists in `lib/tenancy/classification.ts` that a
    fork's model is tested against. Enabling it is
    [`.context/architecture/multi-tenancy.md`](./.context/architecture/multi-tenancy.md))
  - the ESLint app-boundary rule governing `lib/app/**` (root `eslint.config.mjs`)
  - admin breadcrumb labels and header slot (`BreadcrumbLabel` / `useBreadcrumbLabels` from `components/admin/breadcrumb-context.tsx`, and the `#admin-header-slot` element in `components/admin/admin-header.tsx`) — how a page names its record-id segment, and where it can render header content
  - brand mark component (`components/brand/brand-mark.tsx` — fork-owned scaffold; the default returns `BRAND.name` as a bare string, so a fork replaces markup rather than filling a blank)
  - admin band (`components/brand/admin-band.tsx` — fork-owned scaffold; `AdminBand` (full width above the admin sidebar and page, handed `orgName` and `orgTierPages`) ships rendering nothing, and `adminBandCarriesHeaderActions` (off) moves the user actions and acting org out of `AdminHeader`, via its `actionsInBand` prop, for a band that renders `ActingOrgLabel` (`components/admin/acting-org-label.tsx`) and `HeaderActions` itself; `app/admin/layout.tsx` renders the band)
  - sign-in brand slots (`components/brand/auth-brand.tsx` — fork-owned scaffold; `AuthBand` (full width above the auth pages' centred column) and `AuthBrand` (above the form inside it) both ship rendering nothing, and `app/(auth)/layout.tsx` renders them)
  - fork theme (`app/brand-theme.css` — per-surface CSS-variable overrides, ships empty, imported by `app/layout.tsx`)
  - fork fonts and root metadata (`app/brand-root.ts` — fork-owned scaffold; `brandFontClassName` (the `next/font` classes `app/layout.tsx` puts on `<html>`) and `brandRootMetadata` (merged over the root metadata) both ship empty)
  - browser-tab icons (`app/favicon.ico`, `app/icon.svg` — fork-replaced assets on the Next file convention, linked by Next with no `layout.tsx` entry)
  - fork schema tier (`prisma/schema/app.prisma` — ships empty; the reserved `/app` and `/framework` tiers generally, see [`CUSTOMIZATION.md`](./CUSTOMIZATION.md#the-appplatform-model))

- **Documented public APIs** —
  - `withAuth()`, `withAdminAuth()`, their options (`resource`, `scope`, `ownership`/`RouteOwnership`, and `withAdminAuth`'s `tier`) and the `AuthenticatedSession` they hand a handler — `principal` and `subjectFilter` — from [`lib/auth/guards.ts`](./lib/auth/guards.ts)
  - admin tiers (§111): `AdminTier`, `ORG_TIER_ADMIN_PAGES`, `ORG_TIER_ADMIN_ROUTES`, `CORE_ADMIN_SECTIONS` and `adminPageTier()` from [`lib/auth/admin-tier.ts`](./lib/auth/admin-tier.ts), `orgTierAdminPages()` from [`lib/auth/org-tier-admin-pages.ts`](./lib/auth/org-tier-admin-pages.ts), `NavItem.tier` in `lib/admin-nav/registry.ts`, and the default policy's answer to `scope.tier: 'org'` — how a surface, a fork's included, places itself in the org tier; and named tiers (t-999): `registerAdminTier()`, `NamedAdminTierDefinition`, `NamedAdminTier` and `DeclaredAdminTier` from `lib/auth/admin-tier.ts`, and the default policy's answer to a registered named tier (the org's OWNER/ADMIN and the tier's holders, nobody else); and switch requirements (§135 t-1034): `requires` on `registerOrgTierAdminPage()`'s options, on `withAdminAuth`'s options and on `NavItem`, `scope.requires` on `AuthorizationScope` with the default policy's answer to it (an org admin or tier holder whose org lacks the switch is refused; a platform admin is not limited), `AdminReach`'s `switchesMet` and `AdminSwitchGrant`, `AdminPageRequirement`, `adminPageRequirementOf()` and `reachesTier()`'s `requires` from `lib/auth/admin-tier.ts`, `adminPageRequirements()` from `lib/auth/org-tier-admin-pages.ts`, and the 403's `details.reason: 'entitlement_required'` (`SWITCH_REQUIRED_REASON` in `lib/tenancy/entitlements.ts`); and how such a surface looks to an org that lacks the switch (t-1053): `whenLacking`, `refusalMessage` and `upgradeUrl` on `EntitlementSwitch`, `switchRequiredMessage()` and `switchUpgradeUrl()` from `lib/tenancy/entitlements.ts`, the 403's `details.upgradeUrl`, `LockedAdminSwitch`, `lockedSwitchFor()` and `lockedAdminPageOf()` from `lib/auth/admin-tier.ts`, and `requestLockedSwitches()` from `lib/auth/admin-page-viewer.ts`; and switches an org's own admins may set (t-1054): `setBy` on `EntitlementSwitch`, `orgSettableSwitches()`, `ORG_SWITCHES_RESOURCE_KIND` and the default policy's answer to it (the org's OWNER/ADMIN acting in it), `setOrgSwitches()`'s `{ refuseUnreadable }` option and `OrgSwitchesUnreadableError` from `lib/tenancy/entitlements.ts`, and `GET` / `PATCH /api/v1/orgs/[id]/entitlements` with its 403 `details.reason: 'switch_set_by_platform'` (see [`.context/auth/authorization.md`](./.context/auth/authorization.md#admin-tiers))
  - `successResponse()`, `errorResponse()` from `lib/api/responses.ts`
  - `serverFetch()` from `lib/api/server-fetch.ts`
  - `logger` from `lib/logging/`
  - org support grants (§121): `GET`/`POST /api/v1/orgs/[id]/support-grants` and `DELETE /api/v1/orgs/[id]/support-grants/[grantId]`; `findOpenSupportGrant()`, `openSupportGrantWhere()`, `grantSupportAccess()`, `revokeSupportGrant()`, `listSupportGrants()` and `SupportGrantError` from `lib/tenancy/support-grants.ts`; `SUPPORT_GRANT_LEVELS` / `DEFAULT_SUPPORT_GRANT_LEVEL` from `lib/tenancy/roles.ts`; `SUPPORT_GRANT_DEFAULT_HOURS` / `SUPPORT_GRANT_MAX_HOURS` and `createSupportGrantSchema` from `lib/validations/tenancy.ts`; entry under a grant (t-824): `verifiedSupportGrant()` and the `'support'` `OrgEntry` source from `lib/tenancy/entry.ts`, the support principal's shape (the default user role in place of the platform role, on the principal and on the handler's session; `presentedRole()` / `presentedSession()` / `withholdsPlatformRole()` / `isRefusedReadOnlyWrite()` / `presentSessionEntry()` / `refuseReadOnlySupportWrite()` and `READ_ONLY_SUPPORT_MESSAGE` from `lib/auth/support-principal.ts`, which also present a platform admin who is a member of any org but the install org as their org role there (t-1032)), `requestSupportSession()` and `requestMemberPlatformAdmin()` from `lib/auth/admin-page-viewer.ts`, `platformRoleWithheld` on `sessionPrincipal()`'s result, and `support` on the `POST /api/v1/orgs/switch` response; the support stamp on audit rows (t-825): `logAdminAction()` filling `supportGrantId` / `supportOrgId` from the tenant context, `AdminAuditEntry.support` for a caller acting on a session from outside it, `listSupportActivity()`, `GET /api/v1/orgs/[id]/support-grants/activity`, and the `support` / `supportGrantId` filters and `supportGrant` field on `GET /api/v1/admin/orchestration/audit-log` (see [`.context/tenancy/support-access.md`](./.context/tenancy/support-access.md))
  - an org's caps in `Org.settings.quotas` (`monthlyBudgetUsd`, `requestsPerMinute`): `readOrgQuotas()` / `loadOrgQuotas()` / `writeOrgQuotas()` and `ORG_QUOTAS_KEY` from `lib/tenancy/org-settings.ts`, with `orgQuotasSchema` / `OrgQuotas` from `lib/validations/tenancy.ts` — what a fork's billing or plan code calls to set an org's monthly budget and request cap; and the window that budget counts over (t-1150): `registerOrgBudgetWindow()`, `OrgBudgetWindow` and `OrgBudgetWindowFn` from `lib/tenancy/entitlements.ts`, and `orgBudgetWindow()`, `utcMonthWindow()` and `OrgCapState.window` from `lib/orchestration/llm/spend-caps.ts`
  - the per-org request counter's cache clear, `forgetOrgRequestCap()` from `lib/security/org-request-cap.ts` — called after a direct `writeOrgQuotas()` so the change applies at once in that process
  - org subdomains (§140 t-1136): `GET` / `POST /api/v1/orgs/[id]/subdomains` and `PATCH` / `DELETE /api/v1/orgs/[id]/subdomains/[subdomainId]`, their answers, the 409 `details.reason` values of a refused claim (`not_allowed`, `taken`, `not_available_yet`) and the error codes in `SubdomainErrorCode` (`lib/tenancy/subdomains.ts`); the `org.subdomains` authorization resource kind; `GET /api/v1/admin/subdomains` (and its `orgId` filter, t-1137), `POST /api/v1/admin/subdomains/[subdomainId]/approve`, `/refuse` (with its `{ reason }` body, t-1137) and `/revoke`, `GET` / `POST /api/v1/admin/subdomains/blocked`, `DELETE /api/v1/admin/subdomains/blocked/[name]` and `DELETE /api/v1/admin/subdomains/holds/[name]`; the `subdomains` meter (`SUBDOMAINS_METER_KEY`, `SUBDOMAINS_DEFAULT_LIMIT` and `defaultMeterLimit()` in `lib/tenancy/meters.ts`), whose limit is one when none is set, for every reader; the 90-day hold (`SUBDOMAIN_HOLD_DAYS`); and the audit actions `subdomain.claim`, `subdomain.reclaim`, `subdomain.release`, `subdomain.set_primary`, `subdomain.approve`, `subdomain.refuse`, `subdomain.revoke`, `subdomain_name.block`, `subdomain_name.unblock` and `subdomain_hold.clear` (see [`.context/tenancy/domains.md`](./.context/tenancy/domains.md))
  - host routing (§140 t-1138): the variable `ORG_SUBDOMAINS_PARENT`; `requestOrg()`, `getRequestHostOrg()`, `credentialServesHost()`, `refuseCredentialOffHost()` and `credentialHostRefusal()` from `lib/tenancy/request-org.ts`, the one server read of the org a request names (no other code reads `TENANT_HEADER_NAME`); `ResolvedRequestOrg`, `HostKind` and `HOST_KIND_HEADER_NAME` from `lib/tenancy/host-routing.ts`; the second argument the proxy passes to `resolveAppFrameAncestors()`; and on an org host the 308s, 404s, 403s and the 503 with `Retry-After` in the spec's "Admin only on the install host" table (see [`.context/tenancy/domains.md`](./.context/tenancy/domains.md))
  - billing (§139 t-1094): the variables `BILLING_PROVIDER`, `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`; `POST /api/v1/billing/webhook/[provider]` and its status codes (404 off, 400 bad signature, 200 handled, 500 retry); `GET /api/v1/orgs/[id]/billing` and its answer (§139 t-1095: the org's plan, subscription state and period, usage, purchasable plans, `mayChange` and `portalAvailable`; §139 t-1097: `allowances`, each metered item's use against its allowance); the billing page at `/admin/billing` as the default `upgradeUrl` when billing is on and a switch has none (t-1095, offered to the org's OWNER and ADMIN); `POST /api/v1/orgs/[id]/billing/checkout` and `/portal`, their `{ url }` answers and their 409 `details.reason` values (`billing_off`, `not_purchasable`, `price_missing`, `already_subscribed`, `no_customer`); the `org.billing` authorization resource kind; the metadata key `sunrise_org_id` the Stripe adapter writes on a customer, session and subscription; and the audit actions `org.billing.checkout` and `org.billing.sync` (see [`.context/billing/billing.md`](./.context/billing/billing.md))
  - sealed secrets (§137): `sealSecret()`, `openSecret()`, `needsReseal()`, `isSealedSecretKeyConfigured()`, `activeSealedSecretKeyId()`, `SealedSecretKeyMissingError`, `SealedSecretOpenError` and `SealedSecretOpenFailure` from `lib/security/sealed-secrets.ts`; the envelope formats they read and write (`v2.<keyId>.…`, and the legacy `v1.…`); the keyring variables `SEALED_SECRET_KEYS`, `SEALED_SECRET_ACTIVE_KEY` and `SEALED_SECRET_LEGACY_KEY`; `resealSealedStores()`, `SealedStoreRegistrationError` and the report types from `lib/security/sealed-stores.ts`; and `npm run secrets:reseal` with its exit codes (see [`.context/security/sealed-secrets.md`](./.context/security/sealed-secrets.md))
  - organisations' own AI keys (§137): the `orgProviderKeysEnabled` orchestration setting and the settings API's refusal to turn it on without a master key; at `multi`, the order `resolveProviderCredential()` follows (an org's saved key before the `lib/app/provider-credentials.ts` resolver, which it never reaches while the org holds a key for the row), the `credential_unavailable` refusal of a key that cannot be used, and the credential identity `org-key:<orgId>:<keyRowId>:<version>` its breaker and in-flight keys carry; the org's own-keys API `/api/v1/orgs/[id]/provider-keys` (its verbs, response shapes, `state` and `saveBlocked` values and refusal reasons) and the authorization resource kind `org.providerKeys` a policy is asked about for it (t-1045); which caps an own-key call counts towards, `AiCostLog.ownKey`, and the own-key figures in `/costs/summary` (`ownKey`, and `ownKeyCostUsd` / `ownKeyMonthSpend` on its trend points and model rows), `/costs` (`ownKeyCostUsd`) and `/costs/orgs` (`ownKeyCostUsd`) (t-1046, t-1058) (see [`.context/orchestration/llm-providers.md`](./.context/orchestration/llm-providers.md#organisations-own-keys))
  - The orchestration admin API surface documented in
    [`.context/api/orchestration-endpoints.md`](./.context/api/orchestration-endpoints.md)
- **Published Prisma model interfaces** —
  - `User`
  - `Org` and `OrgMembership` (`prisma/schema/tenancy.prisma`) — the identity a
    fork's own tenant-owned models bind to; see
    [`.context/tenancy/identity.md`](./.context/tenancy/identity.md)
  - `OrgSupportGrant` and `SupportGrantLevel` (`prisma/schema/tenancy.prisma`) — an
    org's consent for vendor support to act inside it; see
    [`.context/tenancy/support-access.md`](./.context/tenancy/support-access.md)
  - `AiAdminAuditLog.supportGrantId` (FK to `OrgSupportGrant`, `SetNull`) and
    `AiAdminAuditLog.supportOrgId` (no FK) — the grant and the org an audit row
    was made under, null outside a support session (§121 t-825)
  - `AiOrgProviderKey` (`prisma/schema/orchestration-providers.prisma`) — an org's
    own sealed key for one provider row, unique per org and row; its `sealedKey`
    is opened only by `lib/orchestration/llm/org-provider-keys.ts`, and a read
    elsewhere must leave it out (§137 t-1044)
  - `OrgBillingSubscription` and `BillingSubscriptionStatus`
    (`prisma/schema/platform.prisma`) — which plan an org is on, one row per
    org, and the provider subscription behind it; it names no person
    (§139 t-1093, see [`.context/billing/billing.md`](./.context/billing/billing.md));
    its `providerStatus`, `providerLive` and `cancelAtPeriodEnd`, and its unique
    (`provider`, `customerRef`) (§139 t-1094)
  - `BillingWebhookEvent` (`prisma/schema/platform.prisma`) — the billing
    webhook's event ledger, unique on (`provider`, `eventId`), org-owned, in
    the org export (§139 t-1094)
  - `BillingUsageReport` and `BillingUsageReportStatus`, and
    `BillingUsageNotice` (`prisma/schema/platform.prisma`) — one usage report
    per (`orgId`, `meterKey`, `periodStart`) and one warn notice per
    (`orgId`, `meterKey`, `periodStart`, `threshold`), org-owned, in the org
    export; and `OrgBillingSubscription.endedAt` (§139 t-1097)
  - `OrgSubdomain` and `OrgSubdomainStatus`, `OrgSubdomainHold` and
    `OrgSubdomainBlockedName` (`prisma/schema/tenancy.prisma`) — an org's names
    on the install's parent domain (org-owned, in the org export; `name`
    unique across the install, `primaryOrgId` set on the org's one primary),
    the 90-day holds on names that stopped being live, and the names staff
    blocked (§140 t-1136, see [`.context/tenancy/domains.md`](./.context/tenancy/domains.md))
  - The `Ai*` orchestration models the admin API exposes (see
    [`.context/orchestration/admin-api.md`](./.context/orchestration/admin-api.md))

### Not covered

- Internal `lib/orchestration/<deep internals>` — executors, the registry's
  internal types, helpers not re-exported from a documented module.
- Undocumented helpers and internal types anywhere in `lib/`.
- The precise SQL of any individual migration. (The schema interface is
  covered; how a given migration got there is not.)
- Anything not exported from a documented module.

> **We can widen this list without a MAJOR bump; we can only narrow it with a
> MAJOR bump.** That asymmetry is why the contract defaults tight — promising
> coverage we later need to remove is the painful direction. If something not
> on the list ought to be, raise it; we can promote it in a MINOR.

---

## SemVer rules (at 1.0+)

Once the platform graduates to `1.0.0`, releases obey `MAJOR.MINOR.PATCH`
strictly:

- **MAJOR** — **incompatible** change to the public surface. Forks must do real
  merge work.
  - A seam's signature changes incompatibly (e.g. `registerNavSection()` gains
    a required argument).
  - An exported public API is removed (e.g. `withAuth()` deleted).
  - A published Prisma model field is dropped, renamed non-additively, or has
    its type narrowed.
- **MINOR** — **additive** change to the public surface. Forks merge cleanly.
  - A new seam (e.g. a new registry).
  - A new optional capability or argument on an existing seam.
  - A new published Prisma model, or a new optional column on one.
- **PATCH** — bug fixes, internal refactors, doc changes. Forks merge as a
  no-brainer.

> **Don't:** bump MAJOR for an _internal_ refactor that doesn't touch the
> public surface — the surface is the contract, not the implementation. If
> something internal moves and nothing in the "Covered" list above changes,
> it's a PATCH.

---

## `0.x` (alpha) semantics — loose by design

SemVer explicitly allows this:

> Major version zero (0.y.z) is for initial development. Anything MAY change at
> any time. The public API SHOULD NOT be considered stable.
> — [SemVer §4](https://semver.org/#spec-item-4)

In practice, during `0.x`:

- Bump **MINOR** for meaningful new public surface; **PATCH** for fixes.
- We are **not** obligated to bump MAJOR for breaking changes — we'd be stuck
  at `0.x` forever if we did, since by definition the surface isn't stable
  yet. Breaking changes still get a CHANGELOG entry; they just don't force
  a MAJOR.
- `SUNRISE_VERSION` still updates per release, so forks can pin to a known
  revision. They just shouldn't expect SemVer's strict guarantees between two
  `0.x` versions.
- **Forks should expect real merge work between any two `0.x` releases.**
  Adopt the platform at this stage knowing the surface is still settling.

---

## Graduating to 1.0

There are no pre-set graduation criteria. `1.0.0` is the deliberate "we'll
commit to the SemVer contract above" decision — a judgement call between the
Sunrise maintainers when the surface "feels right" and at least one production
app has shipped on Sunrise.

When we graduate, the strict rules above kick in: a MAJOR bump from that point
on means a real break in the contract, and forks can rely on MINOR/PATCH
upgrades being safe to merge.

---

## Release cadence: release-on-demand

Releases are tagged deliberately, not on every merge to main. A release means
_"we believe this batch is worth depending on"_ — there's an explicit
checkpoint, a dated `CHANGELOG.md` entry, and a `vX.Y.Z` git tag.

The trade-off: between releases, `main` may have commits not yet reflected in
the version. A fork tracking `main` is effectively on `vX.Y.Z + N unreleased
commits`. That's acceptable for the current stage; we'll reassess after a few
releases give us a feel for cadence.

Mechanics: [`CONTRIBUTING.md` → "Cutting a release"](./CONTRIBUTING.md#cutting-a-release).

---

## Tracking the version in a fork

If you're building **on** Sunrise rather than maintaining it, the fork-side
guide lives in
[`CUSTOMIZATION.md` → "Tracking your Sunrise version"](./CUSTOMIZATION.md#8-tracking-your-sunrise-version)
— where the constant lives, why it's separate from your `package.json.version`,
how it travels through upstream merges, and where you might surface it in
your own app.

---

## What's NOT (yet) part of the contract

These are mentioned in the proposal as **deferred past 1.0**. Don't depend on
any of them yet:

- **Pre-release tags** like `1.1.0-rc.1` — useful when external fork adoption
  grows; defer until then.
- **`git describe --tags`-derived version strings** — e.g. encoding "15 commits
  ahead of `v1.0.0`" automatically. Worth considering once we've shipped a few
  releases.
- **A `/api/sunrise-version` discovery endpoint** — only meaningful when the
  HCE Hub starts consuming it.
- **Automated release tooling** (`changesets`, `release-please`, etc.) —
  overkill until release frequency demands it.

When/if any of these land, they'll be added here.
