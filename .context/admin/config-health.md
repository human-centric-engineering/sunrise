# Admin config health

Some settings are optional in the env schema, so the app boots without them,
but a feature quietly stops working when they are missing: no LLM provider key,
no email, a serverless database with no connection pooler. Before this, the only
sign was a log line or a user reporting it. Config health names them in the
admin area (#865).

## What it checks

Sunrise's checks, in `lib/config-health/checks.ts`:

| Key                                  | Severity | Applies                          | Passes when                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------ | -------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `llm_provider`                       | critical | always                           | an **active** provider can be reached: a key through the credential seam, or a local provider (`filterProvidersWithCredential`)                                                                                                                                                                                                                                                                                                                                                                                          |
| `confidential_model`                 | warning  | always                           | no confidential-content policy of `approved_only` or `local_only` is in force (global or on any active agent), or the model for confidential messages is set and usable (`confidentialModelProblem`): without it such messages are refused rather than moved (§130 t-1038)                                                                                                                                                                                                                                               |
| `org_provider_keys_master_key`       | critical | multi only                       | organisations' own AI keys are switched off, or a sealed-secret master key is configured (`isSealedSecretKeyConfigured`): with the switch on and no key, every call from an org that saved its own key is refused (§137 t-1044)                                                                                                                                                                                                                                                                                          |
| `retired_model_in_use`               | critical | always                           | no catalogue model past its retirement day is still used by an agent or workflow (in any org) or by an install setting: calls to it fail (§136 t-1065, `retiringModelsInUse`)                                                                                                                                                                                                                                                                                                                                            |
| `retiring_model_in_use`              | warning  | always                           | no catalogue model with a retirement day still to come is in use: it works until the day, then fails (§136 t-1065)                                                                                                                                                                                                                                                                                                                                                                                                       |
| `embedding_vectors_of_another_model` | warning  | always                           | no chunk or message vector of a model (or width) other than the one in use is stored while no embedding switch is running: such rows are left out of search. While the latest switch is `done`, message vectors of the model it switched from are the backfill's to remove and do not count (§132 t-1253, `vectorsOfAnotherModelWithNoSwitch`)                                                                                                                                                                           |
| `email`                              | warning  | always                           | `isEmailEnabled()` (Resend is configured)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `db_pooler`                          | warning  | Vercel only                      | `DATABASE_URL` looks pooled: Neon `-pooler`, Supabase `.pooler.` or `:6543`, `pgbouncer=true`/`1`, or Prisma Accelerate (`prisma://`, `prisma+postgres://`)                                                                                                                                                                                                                                                                                                                                                              |
| `billing_setup_failed`               | critical | always                           | the app's billing setup (`initAppBilling()`) did not fail in this process (`billingPlansFailed()`), whatever `BILLING_PROVIDER` says. When it did, its plans, the providers it registers, its AI charging and its fallback plan were rolled back: no plan applies and nothing is charged for AI use until a fixed deploy, and use made meanwhile is decided then ([below](#a-failed-billing-setup)) (t-1242)                                                                                                             |
| `billing_provider`                   | critical | `BILLING_PROVIDER` set, at multi | the provider it names is on: `stripe` with `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` set, or one the app registers in `lib/app/billing.ts` whose own keys are set (`billingProviderState()`). Otherwise billing is off: no checkout, and the webhook answers off (§139 t-1094)                                                                                                                                                                                                                                     |
| `billing_single_tenant`              | warning  | `BILLING_PROVIDER` set           | the install is at `TENANCY_MODE=multi`; billing does not apply at single (§139 t-1094)                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `billing_fallback_plan`              | warning  | billing on                       | the app names a fallback plan (`setFallbackPlan()`): without one, an org whose subscription ends has every switch its plan decided turned off and keeps its limits and budget (§139 t-1094)                                                                                                                                                                                                                                                                                                                              |
| `ai_charging_price_book`             | critical | AI charging chosen               | a price book version has been published: with none, nothing can be priced, prepaid orgs are refused paid AI calls and no charge is made (§144 t-1215)                                                                                                                                                                                                                                                                                                                                                                    |
| `ai_charging_missing_tier`           | warning  | AI charging chosen               | no org holds a tier that the version it is on lacks (a new version dropped it, or the org is pinned to an older one); one that does is charged at that version's default tier (§144 t-1215)                                                                                                                                                                                                                                                                                                                              |
| `ai_charging_unrated_model`          | warning  | AI charging per native token     | no model a charged org used in the last 30 days lacks a token rate in the current version; one that does is charged at the fallback markup, or refused when the version sets none (§144 t-1215)                                                                                                                                                                                                                                                                                                                          |
| `ai_charging_sweep_failing`          | critical | AI charging chosen               | no org has an AI charge that failed and has waited the app's warning level (`waitingChargeAlertMinutes`, an hour by default) to be charged or written off (`FailedAiCharge`), whatever the org's status or exemption; nor an active, charged org whose sweep runs have failed as a whole that long (`OrgBillingAccount.chargeSweepFailingSince`). A waiting charge is retried however old it is and stays listed until charged or written off on the org's page; names each org's id and name only (§144 t-1224, t-1233) |
| `ai_charging_refund_undecided`       | warning  | AI charging chosen               | no org has a pack's refund, or a lost dispute, left more than a day without a decision on its credits (`BillingPaymentReversal`, undecided); staff decide on the org's page, or the app decides with `refundDecision` (§144 t-1239)                                                                                                                                                                                                                                                                                      |
| `ai_charging_refund_failed`          | warning  | AI charging chosen               | no org has a refund that failed or was cancelled at the payment provider after credits were removed for it, unsettled (`BillingPaymentReversal.failedAt`); staff give the credits back or leave the balance alone on the org's page (§144 t-1232, t-1239)                                                                                                                                                                                                                                                                |

Required settings (`DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`,
`NEXT_PUBLIC_APP_URL`) are not checked: the app does not start without them.

**`CRON_SECRET` is deliberately not a core check.** The maintenance tick accepts
either it or an admin API key (`app/api/v1/admin/orchestration/maintenance/tick/route.ts`),
so an install driving the tick with a key would be told something is missing
when nothing is. A fork whose cron needs the secret adds the check itself
(ConQuest does).

## Presence only, never values

Every `detect()` returns a boolean. The report carries each check's key, label,
severity, description, remediation, optional docs path, and `present` /
`applicable` flags, and nothing read from the environment. The route logs the
summary counts only. `tests/unit/lib/config-health/run.test.ts` asserts a
secret set in the environment never appears in the report.

## How it is shown

`runConfigHealthChecks()` (`lib/config-health/run.ts`) runs Sunrise's checks,
then the fork's. A `productionOnly` check, and one whose `applicable()` returns
false, is reported `applicable: false, present: true`, so it is never flagged.
`summary` counts the unmet applicable checks by severity, met ones as `ok`, and
checks that could not run as `failed` only, never under a severity.

- **API:** `GET /api/v1/admin/config-health` (`API.ADMIN.CONFIG_HEALTH`),
  `withAdminAuth` with no tier, so platform admins only.
- **Overview card:** `/admin/overview` loads the report on the server and
  renders `<ConfigHealthBanner variant="card" />`, listing every unmet check
  with its fix. Nothing when all pass, or when the load fails (an org admin
  cannot read the route; the page treats their 403 as expected, so it is not
  logged).
- **Banner on every admin page:** `<ConfigHealthGlobalBanner />` in
  `app/admin/layout.tsx`, mounted for platform reach only. It shows a one-line
  strip when a **critical** check fails. It loads the report on navigation, but
  reuses one under a minute old: once only would leave a provider fixed in the
  admin flagged until a reload, and every click would spend the `admin`
  rate-limit budget the pages themselves need. A failed load clears the strip.
  It shows nothing on the overview, where the card already lists the same
  thing.

### A failed billing setup

`billing_setup_failed` asks the billing init gate whether it settled
`failed` in this process (t-1242): the app's `initAppBilling()` threw, or a
plan it registered failed its check. It applies whatever `BILLING_PROVIDER`
says and at either tenancy mode, so an app that charges for AI use with no
payment provider is told too. An app that registers nothing never fails, so
never sees it. Its words are read from the catalogue when the report is
built (`englishOnly.configHealth.billingSetupFailed`), so an app rewords them
with `overridePlatformMessages('en', …)`. It reports presence only: what the
init threw is in the server log, on a line beginning `billing: initAppBilling`,
and never in the report.

**One fault, one item.** `billing_provider` stands aside while the setup has
failed and the provider named is not Stripe and not registered
(`billingProviderState()` reason `registration_failed`): the registry was
rolled back, so it cannot tell a provider the setup registered from a key it
never would, and a `BILLING_PROVIDER` naming the wrong key shows once the
setup is fixed. And
`billing_fallback_plan` stands aside while the setup failed, since the
fallback it named was rolled back too. A provider off for a reason of its
own (Stripe chosen with its keys missing) is still listed beside it.

**A check that throws** (a database read failing, a bug in a fork's check) does
not take the report down. It is logged as `Config health check failed` and
reported `present: false, failed: true`. The card shows it as a check that could
not run; the strip leaves it out, because the setting is not known to be missing.
The provider check counts here too when the credential resolver fails for every
active provider: the keys may well be set, so it is not reported as missing.

## Adding a check

- **Sunrise:** add a `ConfigHealthCheck` to `CONFIG_HEALTH_CHECKS` in
  `lib/config-health/checks.ts`.
- **A fork:** add it to `appConfigHealthChecks` in `lib/app/config-health.ts`
  (fork-owned scaffold, ships empty). Your checks run after Sunrise's.

```ts
// lib/app/config-health.ts — yours to edit (ships empty)
import type { ConfigHealthCheck } from '@/lib/config-health/types';

export const appConfigHealthChecks: ConfigHealthCheck[] = [
  {
    key: 'STRIPE_SECRET_KEY',
    label: 'Stripe',
    severity: 'critical',
    description: 'Billing is off without it.',
    remediation: 'Set STRIPE_SECRET_KEY and redeploy.',
    detect: () => !!process.env.STRIPE_SECRET_KEY,
  },
];
```

Fields: `key`, `label`, `severity` (`critical` shows on every page; `warning`
and `info` on the overview card only), `description` (what stops working),
`remediation` (what to set), and optionally `docsPath`, `productionOnly` (for a
setting development handles another way) and `applicable()` (for a check that
only makes sense on some hosts). Keep `detect` to a presence check: the report
goes to the browser.

## Related

- `.context/admin/orchestration-providers.md` — providers and their keys
- `.context/email/overview.md` — email configuration
- `.context/environment/database-env.md` — pooled connection strings
