/**
 * Platform config-health registry — the known operationally-critical settings.
 *
 * These are settings that are OPTIONAL in the env schema (`lib/env.ts`) — so the app boots without
 * them — yet silently disable features when missing. The startup-enforced vars (`DATABASE_URL`,
 * `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `NEXT_PUBLIC_APP_URL`) are deliberately NOT listed: the
 * process can't start without them, so at runtime they're never missing.
 *
 * Every `detect` reports presence only — never a secret value. For a plain env var,
 * `!!process.env[...]`; for anything about a provider row, the credential seam
 * (`hasProviderCredential` / `filterProvidersWithCredential` in
 * `lib/orchestration/llm/provider-credentials.ts`), never `isApiKeyEnvVarSet`: a fork's
 * resolver may leave the env var deliberately empty. Forks add their own checks via
 * `lib/app/config-health.ts`.
 */

import { failingChargeSweeps } from '@/lib/billing/balance/charge';
import {
  orgsWithFailedRefunds,
  orgsWithUndecidedRefunds,
} from '@/lib/billing/balance/refund-decisions';
import { packsSellable, spendTaxedPackThroughOwnTax } from '@/lib/billing/balance/packs';
import { topUpChargeable } from '@/lib/billing/balance/top-up';
import {
  billingEnabled,
  billingProviderState,
  billingProviderTaxCapability,
} from '@/lib/billing/config';
import { aiCharging, billingPlansFailed, billingTaxMode, fallbackPlan } from '@/lib/billing/plans';
import {
  hasPublishedPriceBook,
  modelsWithoutTokenRate,
  orgsMissingTier,
} from '@/lib/billing/price-book';
import { isEmailEnabled } from '@/lib/email/client';
import { englishOnlyTranslator } from '@/lib/i18n/english-only';
import { env } from '@/lib/env';
import { prisma } from '@/lib/db/client';
import { confidentialModelProblem } from '@/lib/orchestration/llm/confidential-route';
import { classifyProvidersByCredential } from '@/lib/orchestration/llm/provider-credentials';
import { vectorsOfAnotherModelWithNoSwitch } from '@/lib/orchestration/knowledge/embedding-switch/mixed-store';
import { getOrchestrationSettings } from '@/lib/orchestration/settings';
import {
  retiringModelsInUse,
  type RetiringModelsInUse,
} from '@/lib/orchestration/model-lifecycle/uses';
import { isSealedSecretKeyConfigured } from '@/lib/security/sealed-secrets';
import { isMultiTenant } from '@/lib/tenancy/context';
import type { ConfigHealthCheck } from '@/lib/config-health/types';

/**
 * A retiring-model check's presence signal: `false` when a model in `state`
 * is known to be in use; `true` when none is and none is unknown. Throws
 * when none is known but the app's report on one failed (§136 t-1067), so
 * the runner reports the check as unable to run rather than clear or alert.
 */
function inUseIn(state: 'retiring' | 'retired', uses: RetiringModelsInUse): boolean {
  if (uses[state] > 0) return false;
  if (uses.unknown[state] > 0) {
    throw new Error(
      `The app's own uses of ${uses.unknown[state]} ${state} model(s) could not be read`
    );
  }
  return true;
}

/**
 * The billing-setup check's words, from the catalogue
 * (`englishOnly.configHealth.billingSetupFailed`), so an app can reword them
 * with `overridePlatformMessages('en', …)`. Read when the report is built.
 */
function billingSetupWords(key: 'label' | 'description' | 'remediation'): string {
  return englishOnlyTranslator('englishOnly.configHealth.billingSetupFailed')(key);
}

/**
 * Substrings that mark a `DATABASE_URL` as going through a pooler: Neon's
 * `-pooler` host, Supabase's `.pooler.` host (session mode on 5432 as well as
 * transaction mode on 6543), PgBouncer's flag in either spelling, and Prisma
 * Accelerate / Prisma Postgres, which pool on their side.
 */
const POOLER_MARKERS = [
  '-pooler',
  '.pooler.',
  ':6543',
  'pgbouncer=true',
  'pgbouncer=1',
  'prisma://',
  'prisma+postgres://',
];

export const CONFIG_HEALTH_CHECKS: ConfigHealthCheck[] = [
  {
    key: 'llm_provider',
    label: 'LLM provider',
    severity: 'critical',
    description:
      'No active AI provider can be reached (a key set, or a local provider), so chat, ' +
      'extraction, and report generation will fail.',
    remediation:
      'Under Admin → Orchestration → Providers, make sure a provider is active and has its key ' +
      '(its API-key env var, or your credential resolver), or add a local one.',
    docsPath: '.context/admin/orchestration-providers.md',
    detect: async (): Promise<boolean> => {
      // Only ACTIVE providers count — a disabled provider throws `provider_disabled` at runtime, so
      // a keyed-but-inactive row must not read as "usable". Reachable is core's own rule: a key
      // through the credential seam, or a local provider, which needs none.
      const providers = await prisma.aiProviderConfig.findMany({
        where: { isActive: true },
        // Only what the credential seam reads.
        select: {
          id: true,
          slug: true,
          name: true,
          providerType: true,
          apiKeyEnvVar: true,
          isLocal: true,
        },
      });
      const { reachable, unavailable } = await classifyProvidersByCredential(providers);
      if (reachable.length > 0) return true;
      // Nothing reachable because the resolver failed is not a missing key: the
      // check could not tell, so it throws and the runner reports it as failed.
      if (unavailable.length > 0) {
        throw new Error(`credential resolver failed for ${unavailable.length} active provider(s)`);
      }
      return false;
    },
  },
  {
    key: 'confidential_model',
    label: 'Model for confidential messages',
    severity: 'warning',
    description:
      'A confidential-content policy sends some messages only to local or trusted providers, and ' +
      'no usable model for confidential messages is set, so such a message is refused on an agent ' +
      'whose provider is neither, rather than answered.',
    remediation:
      'Under Admin → Orchestration → Settings → LLM privacy, choose a model for confidential ' +
      'messages: a chat model on a local provider, or on one ticked "Trusted with confidential ' +
      'content". Leave it unset only if refusing those messages is what you want.',
    docsPath: '.context/privacy/llm-privacy-layer.md',
    // Satisfied unless a policy that moves conversations is in force, here or
    // on an agent, and the model it would move them to is missing or unusable
    // (§130 t-1038). An agent already on a local or trusted provider never
    // moves, but the policy says confidential content may arrive, so the
    // check asks about the policy rather than each agent's provider.
    detect: async (): Promise<boolean> => {
      const moving = ['approved_only', 'local_only'];
      const settings = await getOrchestrationSettings();
      const strict =
        moving.includes(settings.privacyConfidentialPersonal) ||
        moving.includes(settings.privacyConfidentialCommercial) ||
        (await prisma.aiAgent.findFirst({
          // A deactivated agent answers nothing, so needs no model.
          where: {
            isActive: true,
            OR: [
              { privacyConfidentialPersonal: { in: moving } },
              { privacyConfidentialCommercial: { in: moving } },
            ],
          },
          select: { id: true },
        })) !== null;
      if (!strict) return true;
      return (
        settings.confidentialModel !== null &&
        (await confidentialModelProblem(settings.confidentialModel)) === null
      );
    },
  },
  {
    key: 'org_provider_keys_master_key',
    label: "Master key for organisations' own AI keys",
    severity: 'critical',
    // Only multi reads orgs' keys: at single the one org's key is the install's.
    applicable: () => isMultiTenant(),
    description:
      "Organisations' own AI keys are switched on, and no master key to open them is configured, " +
      'so every AI call from an organisation that has saved its own key is refused.',
    remediation:
      'Configure SEALED_SECRET_KEYS and SEALED_SECRET_ACTIVE_KEY with the master key the saved ' +
      'keys were sealed under. If it is lost, those organisations must save their keys again.',
    docsPath: '.context/security/sealed-secrets.md',
    // §137 t-1044. Satisfied while the switch is off: then nothing needs it.
    detect: async (): Promise<boolean> => {
      const settings = await getOrchestrationSettings();
      return !settings.orgProviderKeysEnabled || isSealedSecretKeyConfigured();
    },
  },
  {
    key: 'retired_model_in_use',
    label: 'Retired AI model still in use',
    severity: 'critical',
    description:
      'A model its provider has retired is still used by an agent, a workflow, a default ' +
      "setting or the app's own code, so calls to it fail.",
    remediation:
      'Under Admin → Orchestration → Providers → Models, open each model marked Retired: it lists ' +
      'what still uses it. Move those to its replacement, or to another model. A default shown as ' +
      "the system's suggestion is fixed by saving a default under Settings.",
    docsPath: '.context/orchestration/llm-providers.md',
    // §136 t-1065. Counts every org's agents and workflows: the catalogue is
    // shared, so a retired model one org still uses is the operator's to see.
    // And the app's own uses (§136 t-1067); a failed report of them makes
    // this check unable to run, never an alert, unless a retired model is
    // known to be in use anyway.
    detect: async (): Promise<boolean> => inUseIn('retired', await retiringModelsInUse()),
  },
  {
    key: 'retiring_model_in_use',
    label: 'Retiring AI model in use',
    severity: 'warning',
    description:
      'A model its provider is about to retire is still used by an agent, a workflow, a default ' +
      "setting or the app's own code. It works until its retirement day, then calls to it fail.",
    remediation:
      'Under Admin → Orchestration → Providers → Models, open each model marked Retiring: it lists ' +
      'what uses it and its replacement. Move those before the day.',
    docsPath: '.context/orchestration/llm-providers.md',
    detect: async (): Promise<boolean> => inUseIn('retiring', await retiringModelsInUse()),
  },
  {
    key: 'embedding_vectors_of_another_model',
    label: 'Search vectors of another embedding model',
    severity: 'warning',
    description:
      'Some documents or messages hold vectors made by an embedding model other than the one in ' +
      'use, and no switch of the model is running. Search reads only the model in use, so those ' +
      'documents and messages are left out of search.',
    remediation:
      'Switch the embedding model under Admin → Orchestration → Settings: a switch re-embeds every ' +
      'document with the model it goes to, then moves search across. Or upload the documents ' +
      'left out again, so they are embedded with the model in use.',
    docsPath: '.context/orchestration/embedding-switch.md',
    // §132 t-1253. Every org's vectors: the model in use is the install's.
    detect: async (): Promise<boolean> => !(await vectorsOfAnotherModelWithNoSwitch()),
  },
  {
    key: 'email',
    label: 'Transactional email',
    severity: 'warning',
    description:
      'Email is not configured, so invitations, email verification, and report-ready ' +
      'notifications will not be sent.',
    remediation: 'Set RESEND_API_KEY and EMAIL_FROM.',
    docsPath: '.context/email/overview.md',
    detect: isEmailEnabled,
  },
  // The app's billing setup failed in this process (t-1242): whatever
  // BILLING_PROVIDER says, so an app that charges for AI with no provider is
  // told too. Presence only: whether the init gate settled `failed`, never
  // what it threw. The words are the catalogue's, read when the report is
  // built. An app that registers nothing never fails, so never sees it.
  {
    key: 'billing_setup_failed',
    get label(): string {
      return billingSetupWords('label');
    },
    severity: 'critical',
    get description(): string {
      return billingSetupWords('description');
    },
    get remediation(): string {
      return billingSetupWords('remediation');
    },
    docsPath: '.context/admin/config-health.md',
    detect: (): boolean => !billingPlansFailed(),
  },
  // Billing (§139 t-1094). Each applies only once BILLING_PROVIDER is set, so
  // an install that does not bill sees none of them.
  {
    key: 'billing_provider',
    label: 'Payment provider',
    severity: 'critical',
    // While the app's setup has failed, a provider that is not Stripe and not
    // registered is billing_setup_failed's to report (t-1242): one fault, one
    // item. The rolled-back registry cannot say which key the setup would have
    // registered, so a BILLING_PROVIDER naming a key it never registers is
    // shown once the setup is fixed.
    applicable: (): boolean => {
      if (!isMultiTenant() || !env.BILLING_PROVIDER) return false;
      const state = billingProviderState();
      return state.on || state.reason !== 'registration_failed';
    },
    description:
      'BILLING_PROVIDER is set, but the provider it names is not registered or its keys are ' +
      'not all set, so billing is off: no organisation can start a checkout, and the webhook ' +
      'answers that billing is off.',
    remediation:
      'For Stripe, set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET. For a provider the app adds, ' +
      'check its key matches the one registered in lib/app/billing.ts and set its own keys.',
    docsPath: '.context/billing/billing.md',
    detect: (): boolean => billingProviderState().on,
  },
  {
    key: 'billing_single_tenant',
    label: 'Billing at single tenancy',
    severity: 'warning',
    applicable: () => !!env.BILLING_PROVIDER,
    description:
      'BILLING_PROVIDER is set on an install with one organisation. Billing applies only at ' +
      'TENANCY_MODE=multi, so it is off.',
    remediation: 'Unset BILLING_PROVIDER, or run with TENANCY_MODE=multi.',
    docsPath: '.context/billing/billing.md',
    detect: (): boolean => isMultiTenant(),
  },
  {
    key: 'billing_fallback_plan',
    label: 'Fallback plan for lapsed subscriptions',
    severity: 'warning',
    // A fallback rolled back with a failed setup is billing_setup_failed's (t-1242).
    applicable: () => billingEnabled() && !billingPlansFailed(),
    description:
      'Billing is on and the app names no fallback plan, so an organisation whose subscription ' +
      'ends has every switch its plan decided turned off, and keeps its limits and AI budget.',
    remediation:
      'Name a plan with no price as the fallback, with setFallbackPlan() in lib/app/billing.ts.',
    docsPath: '.context/billing/billing.md',
    detect: (): boolean => fallbackPlan() !== null,
  },
  // Tax at checkout (t-1210). Only once billing is on and the app chose
  // provider-calculated tax (setBillingTax({ mode: 'provider' })).
  {
    key: 'billing_tax_unsupported',
    label: 'Tax at checkout',
    severity: 'critical',
    applicable: () => billingEnabled() && billingTaxMode() === 'provider',
    description:
      'The app asks the payment provider to calculate tax at checkout, and the provider named ' +
      'in BILLING_PROVIDER cannot, so no organisation can start a checkout. The webhook, usage ' +
      'reports and the portal keep running for organisations that already pay. Or the provider ' +
      'charges its own tax and the price list sells a pack taxed when spent, which cannot be ' +
      'bought: tax would be charged twice.',
    remediation:
      'Use a provider that calculates tax (Stripe does), or declare tax: "calculates" or "own" ' +
      'on the provider registered in lib/app/billing.ts and on its capabilities, or choose ' +
      "setBillingTax({ mode: 'none' }). Under a provider that charges its own tax, sell packs " +
      "with taxAt: 'purchase'.",
    docsPath: '.context/billing/billing.md',
    detect: async (): Promise<boolean> => {
      const capability = billingProviderTaxCapability();
      return capability !== undefined && !(await spendTaxedPackThroughOwnTax(capability));
    },
  },
  // Packs (§144 t-1217): the price list sells one and the provider cannot
  // take a one-off payment, so every pack checkout is refused.
  {
    key: 'billing_packs_unsupported',
    label: 'Packs at checkout',
    severity: 'warning',
    applicable: () => billingEnabled() && aiCharging() !== null,
    description:
      'The price list sells packs, and the payment provider named in BILLING_PROVIDER cannot ' +
      'take a one-off payment, so no organisation can buy one: every pack checkout is refused.',
    remediation:
      'Use a provider that sells packs (Stripe does), or declare oneOffCheckout: true on the ' +
      'provider registered in lib/app/billing.ts and implement createPackCheckout and ' +
      'fetchPayment on it.',
    docsPath: '.context/billing/prepaid-balances.md',
    detect: packsSellable,
  },
  // Automatic top-up (§144 t-1218): the price list sells packs and the
  // provider cannot charge a saved card without the customer, so every
  // attempt to turn top-up on is refused (`provider_cannot`).
  {
    key: 'billing_top_up_unsupported',
    label: 'Automatic top-up',
    severity: 'info',
    applicable: () => billingEnabled() && aiCharging() !== null,
    description:
      'The price list sells packs, and the payment provider named in BILLING_PROVIDER cannot ' +
      'charge a saved card without the customer present, so no organisation can turn on ' +
      'automatic top-up: each attempt is refused. Packs can still be bought by hand.',
    remediation:
      'Use a provider that charges without the customer (Stripe does), or declare ' +
      'chargeWithoutCustomer: true on the provider registered in lib/app/billing.ts and ' +
      'implement chargeForPack and fetchPayment on it.',
    docsPath: '.context/billing/prepaid-balances.md',
    detect: topUpChargeable,
  },
  // AI charging (§144 t-1215). Each applies only once the app turned charging
  // on (setAiCharging()), so an install that does not charge sees none.
  {
    key: 'ai_charging_price_book',
    label: 'Price list for AI charging',
    severity: 'critical',
    applicable: () => aiCharging() !== null,
    description:
      'The app charges for AI use and no price list has been published, so nothing can be ' +
      'priced: organisations are refused paid AI calls, and no charge is made.',
    remediation:
      'Draft a price list version, fill in its tiers and rates, and publish it ' +
      '(POST /api/v1/admin/billing/price-book, then …/[id]/publish).',
    docsPath: '.context/billing/prepaid-balances.md',
    detect: hasPublishedPriceBook,
  },
  {
    key: 'ai_charging_missing_tier',
    label: 'Organisations on a tier their price list lacks',
    severity: 'warning',
    applicable: () => aiCharging() !== null,
    description:
      'An organisation holds a tier that the price list version it is on has no tier of (a new ' +
      'version dropped it, or the organisation is pinned to an older one), so it is charged at ' +
      "that version's default tier.",
    remediation:
      'Under each such organisation, add a tier term naming a tier of its version, or move its ' +
      'pin (POST /api/v1/admin/orgs/[id]/pricing-terms).',
    docsPath: '.context/billing/prepaid-balances.md',
    detect: async (): Promise<boolean> => (await orgsMissingTier()).length === 0,
  },
  {
    key: 'ai_charging_unrated_model',
    label: 'AI models in use with no token rate',
    severity: 'warning',
    applicable: () => aiCharging()?.rule === 'per_native_token',
    description:
      'An organisation that is charged per token used a model in the last 30 days that the ' +
      'current price list has no token rate for, so its calls are charged at vendor cost plus ' +
      'the fallback markup, or refused when the price list sets none.',
    remediation:
      'Publish a price list version with token rates for those models ' +
      '(POST /api/v1/admin/billing/price-book, then …/[id]/publish).',
    docsPath: '.context/billing/prepaid-balances.md',
    detect: async (): Promise<boolean> => {
      const charging = aiCharging();
      return charging === null || (await modelsWithoutTokenRate(charging)).length === 0;
    },
  },
  {
    key: 'ai_charging_sweep_failing',
    label: 'AI charges waiting',
    severity: 'critical',
    applicable: () => aiCharging() !== null,
    description:
      "An organisation has an AI charge that failed and has waited the app's warning level (an " +
      'hour unless the app sets another) to be charged or written off, or its AI charge sweep has ' +
      'failed as a whole for that long. A waiting charge is retried however old it is; nothing ' +
      'is dropped unless staff write it off (§144 t-1224, t-1233).',
    remediation:
      'Read the log for "a waiting AI charge failed again" or "the sweep could not charge a cost ' +
      'row" with the organisation\'s id and fix the cause: the next run charges what waits. To ' +
      "not charge one, write it off with a reason on the organisation's page (/admin/orgs/[id]), " +
      'in its AI balance. The warning stays until no charge waits and the sweep runs.',
    docsPath: '.context/billing/prepaid-balances.md',
    detect: async (): Promise<boolean> => (await failingChargeSweeps()).length === 0,
  },
  {
    key: 'ai_charging_refund_undecided',
    label: 'Refunds waiting for a decision on credits',
    severity: 'warning',
    applicable: () => aiCharging() !== null,
    description:
      "A pack's refund, or a lost dispute, has waited more than a day for someone to decide what it " +
      "does to the organisation's credits. Sunrise hears a refund's amount but not why, so by " +
      'default it changes no credits and leaves the choice to staff (§144 t-1239). Until then the ' +
      'organisation can spend the pack’s credits.',
    remediation:
      "On the organisation's page (/admin/orgs/[id]), in its AI balance, decide each refund: remove " +
      'the unused credits, remove another amount, or leave the balance alone. The app can decide ' +
      'some or all itself with refundDecision in setAiCharging().',
    docsPath: '.context/billing/prepaid-balances.md',
    detect: async (): Promise<boolean> => (await orgsWithUndecidedRefunds()).length === 0,
  },
  {
    key: 'ai_charging_refund_failed',
    label: 'Pack refunds that failed at the payment provider',
    severity: 'warning',
    applicable: () => aiCharging() !== null,
    description:
      "A pack's refund failed or was cancelled at the payment provider after credits were removed " +
      'for it, so the organisation has neither the money nor the credits. Nothing is given back by ' +
      'itself (§144 t-1232, t-1239).',
    remediation:
      "On the organisation's page (/admin/orgs/[id]), in its AI balance, give the credits back or " +
      'leave the balance alone, with a reason. The warning clears once every such refund is settled.',
    docsPath: '.context/billing/prepaid-balances.md',
    detect: async (): Promise<boolean> => (await orgsWithFailedRefunds()).length === 0,
  },
  {
    key: 'db_pooler',
    label: 'Pooled database connection (serverless)',
    severity: 'warning',
    // Only meaningful on serverless — a long-running server wants a direct connection.
    applicable: () => !!process.env.VERCEL,
    description:
      'Running on Vercel but DATABASE_URL does not look like a pooled endpoint. A direct connection ' +
      'exhausts Postgres under serverless fan-out.',
    remediation:
      'Point DATABASE_URL at a pooled endpoint (Neon -pooler / Supabase :6543 / Vercel ' +
      'POSTGRES_PRISMA_URL).',
    docsPath: '.context/environment/database-env.md',
    detect: (): boolean => {
      const url = process.env.DATABASE_URL ?? '';
      return POOLER_MARKERS.some((marker) => url.includes(marker));
    },
  },
];
