import { z } from 'zod';
import { appBrandName, appBrandLegalName, appBrandDescription } from '@/lib/app/brand';
import { appEnvSchema } from '@/lib/app/env';
import { readSealedSecretKeyring } from '@/lib/security/sealed-secret-keys';

/**
 * Environment Variable Validation Schema
 *
 * This file centralizes all environment variable validation using Zod.
 * Variables are validated at application startup with fail-fast behavior.
 *
 * ⚠️ IMPORTANT: SERVER-SIDE ONLY
 * This module should ONLY be imported in server-side code:
 * - ✅ Server components (no 'use client')
 * - ✅ API routes (app/api/*\/route.ts)
 * - ✅ Server actions ('use server')
 * - ✅ Middleware (middleware.ts)
 * - ✅ Server utilities (lib/db, lib/auth/config.ts, etc.)
 *
 * ❌ NEVER import this in client-side code:
 * - ❌ Client components ('use client')
 * - ❌ Client utilities (lib/auth/client.ts)
 * - ❌ Browser-only code
 *
 * For client-side code, access NEXT_PUBLIC_* variables directly:
 * const appUrl = process.env.NEXT_PUBLIC_APP_URL
 *
 * @see .context/environment/overview.md for setup guide and usage patterns
 * @see .context/environment/reference.md for complete variable reference
 */

// Server-only environment variables
const serverEnvSchema = z.object({
  // Database
  DATABASE_URL: z.string().url({
    message:
      'DATABASE_URL must be a valid PostgreSQL connection string (e.g., postgresql://user:password@localhost:5432/dbname)',
  }),
  MIGRATE_DATABASE_URL: z
    .preprocess(
      // Blank means unset — the templated-but-empty shape a container env file
      // produces — so every reader (prisma.config.ts, ownerDsn()) agrees.
      (value) => (value === '' ? undefined : value),
      z
        .string()
        .url({
          message:
            'MIGRATE_DATABASE_URL must be a valid PostgreSQL connection string (the owner role, for migrations and db:tenancy:*)',
        })
        .optional()
    )
    .describe(
      'Privileged DSN for migrations, seeds and db:tenancy:enable|disable. Optional: falls back to ' +
        'DATABASE_URL. At TENANCY_MODE=multi the app connects as a NOBYPASSRLS role that does not own ' +
        'the tables, and this keeps the owner (BYPASSRLS) role for the operations that must see every ' +
        'row — see .context/tenancy/isolation.md.'
    ),
  DATABASE_POOL_MAX: z.coerce
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      'Maximum pg connections held by this process. Defaults to 10, which suits one ' +
        'long-running server (docker-compose, Render, Railway). On a function-per-request ' +
        'platform every warm instance holds its own pool, so set 1 and put a transaction ' +
        'pooler in front. See .context/environment/database-env.md.'
    ),

  // Authentication (better-auth)
  BETTER_AUTH_URL: z.string().url({
    message:
      'BETTER_AUTH_URL must be a valid URL (e.g., http://localhost:3000 for local development)',
  }),
  BETTER_AUTH_SECRET: z.string().min(32, {
    message:
      'BETTER_AUTH_SECRET must be at least 32 characters. Generate with: openssl rand -base64 32',
  }),

  // Sealed secrets (see .context/security/sealed-secrets.md). Optional: with
  // none set, nothing can be sealed and every feature that stores a secret
  // refuses to. The three are checked together at boot (see
  // `checkSealedSecretKeyring` below), never echoing a secret.
  SEALED_SECRET_KEYS: z
    .string()
    .optional()
    .describe(
      'Master keys for sealed secrets, as comma-separated id:secret pairs (each secret 32+ characters; generate with: openssl rand -base64 32).'
    ),
  SEALED_SECRET_ACTIVE_KEY: z
    .string()
    .optional()
    .describe('The id, in SEALED_SECRET_KEYS, of the key new secrets are sealed under.'),
  SEALED_SECRET_LEGACY_KEY: z
    .string()
    .optional()
    .describe(
      'The id, in SEALED_SECRET_KEYS, that secrets sealed in the first format (v1., no key id) open under.'
    ),

  // Signup model (see .context/auth/signup-modes.md)
  SIGNUP_MODE: z
    .enum(['open', 'invite_only'])
    .default('open')
    .describe(
      'Who may create an account. "open" (default) = anyone may sign up, the right default ' +
        'for a starter template. "invite_only" = accounts are only created by accepting an ' +
        'admin invitation; both the email/password endpoint and un-invited OAuth signup are ' +
        'refused. The first human on an empty database may still sign up (and becomes ADMIN) ' +
        'so a fresh deployment has an operator to send invitations — that window closes ' +
        'permanently once any human exists. See lib/auth/signup-mode.ts.'
    ),

  // OAuth Providers (optional)
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),

  // Billing (see .context/billing/billing.md). Unset: billing is off.
  BILLING_PROVIDER: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,39}$/, 'a provider key: lower-case letters, digits, _ and -')
    .optional()
    .describe(
      'The payment provider: "stripe", or the key of a provider the app registers in ' +
        'lib/app/billing.ts. Unset: billing is off. Applies only at TENANCY_MODE=multi.'
    ),
  STRIPE_SECRET_KEY: z
    .string()
    .regex(/^(sk|rk)_(test|live)_/, 'a Stripe secret or restricted key: sk_test_..., sk_live_...')
    .optional()
    .describe(
      'Stripe secret key (sk_test_... or sk_live_...). Required when BILLING_PROVIDER=stripe.'
    ),
  STRIPE_WEBHOOK_SECRET: z
    .string()
    .regex(/^whsec_/, "the webhook endpoint's signing secret: whsec_...")
    .optional()
    .describe(
      "The Stripe webhook endpoint's signing secret (whsec_...). Required when BILLING_PROVIDER=stripe."
    ),

  // Email (optional for Phase 1, required in Phase 3)
  RESEND_API_KEY: z.string().optional(),
  EMAIL_FROM: z.string().email().optional(),
  EMAIL_FROM_NAME: z.string().optional(),
  CONTACT_EMAIL: z
    .string()
    .email()
    .optional()
    .describe('Email address for contact form notifications (defaults to EMAIL_FROM)'),
  REQUIRE_EMAIL_VERIFICATION: z
    .string()
    .optional()
    .transform((val) => {
      if (val === undefined) return undefined;
      if (val === 'true') return true;
      if (val === 'false') return false;
      return undefined;
    })
    .describe('Require email verification (defaults to true in production, false in development)'),

  // App Configuration
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),

  // Tenancy model (see .context/architecture/multi-tenancy.md)
  TENANCY_MODE: z
    .enum(['single', 'multi'])
    .default('single')
    .describe(
      'Deployment tenancy model. "single" (default) = standard single-tenant install; the install ' +
        'org is the only org and no query is scoped. "multi" makes the data layer (lib/db/tenancy-extension.ts) ' +
        'scope every operation to the org the request entered and refuse one that entered none; it is ' +
        'correct only with the RLS policies enabled (npm run db:tenancy:enable) and the app connecting as a ' +
        'NOBYPASSRLS role — see .context/architecture/multi-tenancy-design.md.'
    ),

  // Org subdomains (see .context/tenancy/domains.md). Unset: host routing is off.
  ORG_SUBDOMAINS_PARENT: z
    .string()
    .max(253)
    .regex(
      /^(?!-)[A-Za-z0-9-]{1,63}(?<!-)(\.(?!-)[A-Za-z0-9-]{1,63}(?<!-))*$/,
      'a bare domain name such as example.com: no scheme, port, path or wildcard'
    )
    .optional()
    .describe(
      'The domain org subdomains sit under ("example.com" routes acme.example.com to the org ' +
        'holding "acme"). Unset: no host names an org and every request is handled as before. ' +
        'Applies only at TENANCY_MODE=multi. Needs a wildcard DNS record and certificate for ' +
        '*.<parent>; see .context/tenancy/domains.md.'
    ),

  // Capability authorization model (see lib/orchestration/capabilities/dispatcher.ts)
  CAPABILITY_BINDING_MODE: z
    .enum(['permissive', 'strict'])
    .default('permissive')
    .describe(
      'How the capability dispatcher treats a MISSING `AiAgentCapability` row. ' +
        '"permissive" (default) synthesizes a default-allow binding, so deleting a grant does ' +
        'NOT revoke a capability — it widens it, by dropping any customConfig pin. Revoke by ' +
        'setting isEnabled:false and keeping the row. "strict" makes a missing row deny instead. ' +
        'Strict is opt-in because it retroactively revokes every capability an agent relied on ' +
        'implicitly, including the mcp-system agent, which dispatches built-ins with no pivot ' +
        'rows in a default install — audit AiAgentCapability before enabling it. ' +
        'Workflow tool_call steps are EXEMPT: they dispatch under a synthetic ' +
        '"workflow:<id>" agentId that the AiAgentCapability FK rejects, so no binding row can ' +
        'be created for them and strict would deny every one with no available remedy. The ' +
        "step's capabilitySlug is admin-authored config, not a model-chosen tool name, so the " +
        'step itself is the grant. CONSEQUENCE worth knowing before you rely on strict as a ' +
        "revocation: strict's guarantee is AGENT-scoped and does not follow into a workflow. An " +
        'agent bound to run_workflow can reach every capability inside any workflow its ' +
        'customConfig.allowedWorkflowSlugs permits, including one you revoked from that agent ' +
        'directly. Note isEnabled:false does NOT help here either — the workflow path never ' +
        'consults a binding row at all. Audit those allow-lists, or use the capability-scoped ' +
        'off-switches that deny BEFORE any binding is read: isActive:false, or quarantine.'
    ),

  // Logging Configuration (optional)
  LOG_LEVEL: z
    .enum(['debug', 'info', 'warn', 'error'])
    .optional()
    .describe('Logging verbosity level. Defaults to "debug" in development, "info" in production'),

  // Anonymous visitor observability (see .context/logging/visitor-tracing.md).
  // These are read directly from process.env in lib/logging/visitor-id.ts
  // (so they work in the proxy runtime); registered here for documentation
  // and fail-fast validation only.
  LOG_VISITOR_ID: z
    .enum(['true', 'false'])
    .optional()
    .describe(
      'Durable signed anonymous visitor-id cookie + log field for cross-request tracing. ' +
        'Default ON (security/observability feature). Set "false" to disable entirely.'
    ),
  LOG_HTTP_ACCESS: z
    .enum(['true', 'false'])
    .optional()
    .describe(
      'Emit one structured access-log line per request from the proxy (requestId, visitorId, ' +
        'method, path). Default OFF — opt in with "true" to make navigation visible server-side.'
    ),

  // Escalation webhook target policy (optional)
  ESCALATION_WEBHOOK_ALLOW_PRIVATE: z
    .enum(['true', 'false'])
    .optional()
    .transform((val) => val === 'true')
    .describe(
      'Permit the escalation webhook to POST to a private RFC1918 or IPv6 unique-local ' +
        'address. Off by default. Set it only when the escalation relay genuinely runs on ' +
        "the deployment's own private network (a VPC endpoint, say) — it widens the SSRF " +
        'guard for that one target. Link-local (169.254.0.0/16, fe80::/10) stays blocked ' +
        'either way: it hosts credential-vending metadata services beyond the well-known ' +
        '169.254.169.254 — AWS ECS task metadata at 169.254.170.2, EKS Pod Identity at ' +
        '169.254.170.23. CGNAT (100.64.0.0/10) stays blocked too — shared address space, ' +
        "the default Tailscale range, and Alibaba's metadata host. Loopback IS permitted by " +
        'this flag, so a same-pod relay sidecar on 127.0.0.1 works.'
    ),

  // Internal self-calls (optional)
  INTERNAL_API_URL: z
    .string()
    .url({ message: 'INTERNAL_API_URL must be a valid URL (e.g., http://127.0.0.1:3000)' })
    .optional()
    .describe(
      "Base URL server components use to call this app's own API (lib/api/server-fetch.ts). " +
        'Defaults to loopback in development and BETTER_AUTH_URL otherwise. Set it when the ' +
        'public URL is not reachable from inside the server — e.g. a local reverse proxy whose ' +
        'TLS certificate Node does not trust, or a private network where the public hostname ' +
        'resolves elsewhere.'
    ),

  // Security Configuration (optional)
  ALLOWED_ORIGINS: z
    .string()
    .optional()
    .describe(
      'Comma-separated list of allowed CORS origins (e.g., https://app.example.com,https://mobile.example.com). Leave unset for same-origin only.'
    ),

  // Analytics - Server-side API keys (optional)
  GA4_API_SECRET: z
    .string()
    .optional()
    .describe('GA4 API secret for server-side Measurement Protocol tracking'),
});

// Client-side environment variables (NEXT_PUBLIC_* vars)
const clientEnvSchema = z.object({
  NEXT_PUBLIC_APP_URL: z.string().url({
    message:
      'NEXT_PUBLIC_APP_URL must be a valid URL (embedded at build time, must match BETTER_AUTH_URL for consistency)',
  }),

  // Analytics (optional - auto-detected based on available credentials)
  NEXT_PUBLIC_ANALYTICS_PROVIDER: z
    .enum(['ga4', 'posthog', 'plausible', 'console'])
    .optional()
    .describe('Explicit analytics provider selection (auto-detects if not set)'),

  // Google Analytics 4
  NEXT_PUBLIC_GA4_MEASUREMENT_ID: z
    .string()
    .optional()
    .describe('GA4 Measurement ID (G-XXXXXXXXXX)'),

  // PostHog
  NEXT_PUBLIC_POSTHOG_KEY: z.string().optional().describe('PostHog project API key'),
  NEXT_PUBLIC_POSTHOG_HOST: z
    .string()
    .url()
    .optional()
    .describe('PostHog host URL (defaults to https://us.i.posthog.com)'),

  // Plausible
  NEXT_PUBLIC_PLAUSIBLE_DOMAIN: z.string().optional().describe('Domain registered in Plausible'),
  NEXT_PUBLIC_PLAUSIBLE_HOST: z
    .string()
    .url()
    .optional()
    .describe('Plausible host URL (defaults to https://plausible.io)'),

  // Registered late (#662): both were read straight from `process.env` and
  // declared nowhere, so `.env.example` and the env reference described a
  // surface the schema did not know about. Registration is documentation — it
  // does not deliver the value; the Dockerfile build args do that.
  NEXT_PUBLIC_SENTRY_DSN: z
    .string()
    .optional()
    .describe('Sentry DSN. Absent = error tracking stays in no-op mode.'),

  NEXT_PUBLIC_COOKIE_CONSENT_ENABLED: z
    .string()
    .optional()
    .describe('Set to "false" to disable the cookie consent banner. Any other value enables it.'),
});

// Combined schema for type inference.
//
// `appEnvSchema` (fork-readiness seam 11) folds any app-declared server-side
// vars into the same fail-fast parse below, so forks extend the environment
// contract by editing `lib/app/env.ts` — never this core schema. It is merged
// into the server side only; the browser path validates `clientEnvSchema`
// alone, so app server vars are never required (or leaked) client-side.
//
// SECURITY: Zod `.merge()` is right-wins, so a fork that puts a colliding key
// in `appEnvSchema` (e.g. `DATABASE_URL: z.string().optional()`) would silently
// weaken the core requirement — `safeParse(process.env)` would succeed without
// `DATABASE_URL`, breaking the fail-fast promise this module advertises and
// surfacing the failure later as a Prisma crash. Reject collisions here at
// module load so the boot output names the offending key(s).
const coreServerKeys = new Set(Object.keys(serverEnvSchema.shape));
const coreClientKeys = new Set(Object.keys(clientEnvSchema.shape));
const appKeyCollisions = Object.keys(appEnvSchema.shape).filter(
  (key) => coreServerKeys.has(key) || coreClientKeys.has(key)
);
if (appKeyCollisions.length > 0) {
  throw new Error(
    `lib/app/env.ts redeclares core Sunrise env key(s): ${appKeyCollisions.join(', ')}. ` +
      'Forks may extend the schema but must not override core keys (right-wins merge would ' +
      'silently weaken core validation). Rename the colliding key(s) in your appEnvSchema. ' +
      'See .context/environment/overview.md.'
  );
}

const envSchema = serverEnvSchema.merge(appEnvSchema).merge(clientEnvSchema);

/**
 * Validated environment variables with type safety.
 *
 * Import this instead of using process.env directly:
 * ```typescript
 * import { env } from '@/lib/env'
 * const dbUrl = env.DATABASE_URL // Type-safe!
 * ```
 */
export type Env = z.infer<typeof envSchema>;

/**
 * The sealed-secret keyring's three variables, checked together: the active
 * and legacy ids must name keys in `SEALED_SECRET_KEYS`, which a per-field
 * schema cannot see. Checked beside the schema rather than as a refinement:
 * a refined object loses the `.shape` and `.merge()` the app-extension seam
 * depends on, and a refinement on the merged schema does not run when another
 * variable has already failed, so a broken deploy would learn about its
 * keyring one boot later. Each problem names its variable and never contains
 * a secret.
 */
function checkSealedSecretKeyring(
  values: Record<string, string | undefined>
): Record<string, string[]> {
  const read = readSealedSecretKeyring(values);
  const errors: Record<string, string[]> = {};
  if (read.ok) return errors;
  for (const problem of read.problems) {
    (errors[problem.variable] ??= []).push(problem.message);
  }
  return errors;
}

/**
 * The org-subdomain parent must have a dot, and the install host must be the
 * parent or a host under it (§140 t-1139). With `ORG_SUBDOMAINS_PARENT` set, the session cookie is set on the
 * parent at sign-in, which happens on the install host only. A browser
 * refuses a cookie for a domain the host is not under, so with the install
 * elsewhere nobody could stay signed in on an org host. That would show up
 * only once someone tried it, so it is refused at boot instead.
 *
 * Checked beside the schema rather than as a refinement, for the reasons
 * given on {@link checkSealedSecretKeyring}.
 */
export function checkOrgSubdomainsParent(
  values: Record<string, string | undefined>
): Record<string, string[]> {
  const parent = values.ORG_SUBDOMAINS_PARENT?.trim().toLowerCase();
  // At single the parent does nothing (hostRoutingConfig()), so a leftover
  // value is no reason to refuse to start.
  if (!parent || values.TENANCY_MODE !== 'multi') return {};
  // Browsers refuse a cookie whose Domain is a single label, `localhost`
  // included: sign-in answers 200 and stores no session, on any host.
  if (!parent.includes('.')) {
    return {
      ORG_SUBDOMAINS_PARENT: [
        `${parent} is a single label, and browsers refuse a session cookie set on one, so ` +
          'nobody could stay signed in. Use a name with a dot: locally, sunrise.localhost with ' +
          'BETTER_AUTH_URL=http://app.sunrise.localhost:3000. See .context/tenancy/domains.md.',
      ],
    };
  }
  if (!values.BETTER_AUTH_URL) return {};
  let installHost: string;
  try {
    // Without a trailing dot, as hostRoutingConfig() reads it.
    installHost = new URL(values.BETTER_AUTH_URL).hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return {};
  }
  if (installHost === parent || installHost.endsWith(`.${parent}`)) return {};
  return {
    ORG_SUBDOMAINS_PARENT: [
      `The install host (${installHost}, from BETTER_AUTH_URL) must be ${parent} or a host under ` +
        'it, because the session cookie is set on the parent domain at sign-in. See ' +
        '.context/tenancy/domains.md, "Sign in once".',
    ],
  };
}

// Check if we're running in a browser
/**
 * Drop blank `NEXT_PUBLIC_*` values, so "set but empty" means "unset" (#662).
 *
 * A Dockerfile `ENV VAR=$VAR` whose `ARG VAR` was not passed materialises as the
 * EMPTY STRING, not as absent. Zod's `.optional()` accepts `undefined` and
 * rejects `''`, so forwarding the client vars as build args — the thing that
 * makes them deliverable at all — turned every unset one into a hard build
 * failure:
 *
 *     ❌ Invalid environment variables:
 *     { "NEXT_PUBLIC_POSTHOG_HOST": ["Invalid URL"] }
 *
 * That broke `next build` for any fork that had not set all nine, which is all
 * of them. Neither the unit tests nor the delivery check could see it; only an
 * actual container build did.
 *
 * SCOPED TO `NEXT_PUBLIC_` ON PURPOSE, and the scope is the load-bearing part.
 * An earlier version stripped every blank value, which silently widened the
 * change to the server schema's `.default()` enums: `SIGNUP_MODE=""` — the shape
 * a deploy template produces when it interpolates an unset source — stopped
 * failing the enum and started resolving to `.default('open')`. An invite-only
 * deployment would have booted with open signups and said nothing. The same
 * applied to `TENANCY_MODE` and `CAPABILITY_BINDING_MODE` (and to
 * `MCP_SESSION_MODE`, until §39 t-718 removed it).
 *
 * Blank-is-unset is right for a var we forward as a build arg, because Docker
 * gives us no way to distinguish the two. It is wrong for a server var, where a
 * blank means someone templated it incorrectly and should hear about it.
 */
export function withoutBlankClientValues(
  env: Record<string, string | undefined>
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...env };
  for (const [key, value] of Object.entries(out)) {
    if (key.startsWith('NEXT_PUBLIC_') && typeof value === 'string' && value.trim() === '') {
      delete out[key];
    }
  }
  return out;
}

const isBrowser = typeof window !== 'undefined';

// Parse and validate environment variables
// On the client, only validate NEXT_PUBLIC_* variables
// On the server, validate all variables
//
// IMPORTANT: In the browser, we must explicitly construct the env object
// because Next.js only does static replacement for direct property access
// (e.g., process.env.NEXT_PUBLIC_APP_URL), not when passing the entire
// process.env object to a function.
const parsed = isBrowser
  ? clientEnvSchema.safeParse(
      withoutBlankClientValues({
        NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
        // Analytics (optional)
        NEXT_PUBLIC_ANALYTICS_PROVIDER: process.env.NEXT_PUBLIC_ANALYTICS_PROVIDER,
        NEXT_PUBLIC_GA4_MEASUREMENT_ID: process.env.NEXT_PUBLIC_GA4_MEASUREMENT_ID,
        NEXT_PUBLIC_POSTHOG_KEY: process.env.NEXT_PUBLIC_POSTHOG_KEY,
        NEXT_PUBLIC_POSTHOG_HOST: process.env.NEXT_PUBLIC_POSTHOG_HOST,
        NEXT_PUBLIC_PLAUSIBLE_DOMAIN: process.env.NEXT_PUBLIC_PLAUSIBLE_DOMAIN,
        NEXT_PUBLIC_PLAUSIBLE_HOST: process.env.NEXT_PUBLIC_PLAUSIBLE_HOST,
        NEXT_PUBLIC_SENTRY_DSN: process.env.NEXT_PUBLIC_SENTRY_DSN,
        NEXT_PUBLIC_COOKIE_CONSENT_ENABLED: process.env.NEXT_PUBLIC_COOKIE_CONSENT_ENABLED,
      })
    )
  : envSchema.safeParse(withoutBlankClientValues(process.env));

// Server-only: the browser never sees the keyring's variables.
const keyringErrors = isBrowser ? {} : checkSealedSecretKeyring(process.env);
const subdomainErrors = isBrowser ? {} : checkOrgSubdomainsParent(process.env);

if (
  !parsed.success ||
  Object.keys(keyringErrors).length > 0 ||
  Object.keys(subdomainErrors).length > 0
) {
  const fieldErrors: Record<string, string[] | undefined> = {
    ...(parsed.success ? {} : parsed.error.flatten().fieldErrors),
    ...keyringErrors,
  };
  // A parent the schema already refused is left to the schema's message.
  for (const [key, messages] of Object.entries(subdomainErrors)) {
    fieldErrors[key] ??= messages;
  }
  // eslint-disable-next-line no-console -- Startup logging before logger is initialized
  console.error('❌ Invalid environment variables:');
  // eslint-disable-next-line no-console -- Startup logging before logger is initialized
  console.error(JSON.stringify(fieldErrors, null, 2));
  throw new Error(
    'Environment validation failed - check configuration above or see .context/environment/overview.md'
  );
}

/**
 * Validated and type-safe environment variables.
 *
 * All required variables are guaranteed to exist and be valid.
 * Use this throughout the application instead of process.env.
 *
 * On the client, only NEXT_PUBLIC_* variables are validated.
 * On the server, all variables are validated.
 *
 * @example
 * ```typescript
 * import { env } from '@/lib/env'
 *
 * // Type-safe access with autocomplete
 * const secret = env.BETTER_AUTH_SECRET // Server-side only
 * const appUrl = env.NEXT_PUBLIC_APP_URL // Available on both
 * ```
 */
export const env = parsed.data as Env;

/**
 * Warn when a fork upgrades but leaves the REMOVED brand env vars in place (#661).
 *
 * `clientEnvSchema` is not strict, so Zod strips these rather than rejecting
 * them: no validation error, no build warning, no runtime log. A fork on Vercel
 * — where `NEXT_PUBLIC_*` genuinely did reach the build, so these genuinely did
 * work — can merge the release, watch `validate`, the suite and CI all pass, and
 * find its titles, footer copyright and transactional email silently back to
 * "Sunrise". That is the same invisible brand regression this change set out to
 * end, relocated from the deploy path to the upgrade path, so it gets the same
 * treatment: make it say something.
 *
 * Only fires for a field the seam has NOT taken over — a fork that migrated and
 * left a stale line in `.env` is already correct and does not need telling.
 */
/**
 * Which removed brand env vars are set while the matching seam field is empty.
 *
 * PURE, and exported, so the behaviour is tested by calling it rather than by
 * mocking the seam and re-importing this module — a mechanism that raced its own
 * static imports and failed on CI. Takes the reader and the seam as arguments
 * for the same reason.
 *
 * Only reports a field the seam has NOT taken over: a fork that migrated and
 * left a stale line in `.env` is already correct, and warning at it every boot
 * is how a real warning gets tuned out.
 */
export function findOrphanedBrandEnvVars(
  readEnv: (name: string) => string | undefined,
  seam: { name: string | null; legalName: string | null; description: string | null }
): string[] {
  return (
    [
      ['NEXT_PUBLIC_APP_NAME', seam.name],
      ['NEXT_PUBLIC_LEGAL_NAME', seam.legalName],
      ['NEXT_PUBLIC_APP_DESCRIPTION', seam.description],
    ] as const
  )
    .filter(([name, seamValue]) => readEnv(name)?.trim() && !seamValue?.trim())
    .map(([name]) => name);
}

if (!isBrowser) {
  const orphaned = findOrphanedBrandEnvVars((name) => process.env[name], {
    name: appBrandName,
    legalName: appBrandLegalName,
    description: appBrandDescription,
  });

  if (orphaned.length > 0) {
    // eslint-disable-next-line no-console -- Startup logging before logger is initialized
    console.warn(
      `⚠️  ${orphaned.join(', ')} ${orphaned.length === 1 ? 'is' : 'are'} set but no longer read. ` +
        'Brand identity moved to lib/app/brand.ts in #661; these env vars were removed. ' +
        'Your brand is currently falling back to "Sunrise" — move the values into ' +
        'lib/app/brand.ts (see CUSTOMIZATION.md §2) and delete them from .env.'
    );
  }
}

// Log successful validation in development (server-side only)
if (!isBrowser && env.NODE_ENV === 'development') {
  // eslint-disable-next-line no-console -- Startup logging before logger is initialized
  console.log('✅ Environment variables validated successfully');
}
