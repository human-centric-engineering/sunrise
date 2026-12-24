/**
 * Tenancy validation schemas (§106).
 *
 * The request shapes of the org API. The org vocabulary itself lives in
 * `lib/tenancy/roles.ts`; the invitation's org keys are on
 * `invitationMetadataSchema` in `lib/validations/admin.ts`.
 */
import { z } from 'zod';
import { isErrorReference } from '@/lib/errors/reference';
import { cuidSchema, paginationQuerySchema, slugSchema } from '@/lib/validations/common';
import { createEmailSchema } from '@/lib/validations/auth';
import { englishValidation, type ValidationT } from '@/lib/validations/messages';
import { ORG_ROLES, ORG_STATUSES, SUPPORT_GRANT_LEVELS } from '@/lib/tenancy/roles';
import { ORG_ID_SHAPE } from '@/lib/tenancy/resolver';
import { PRIVACY_TIGHTENING_MODES } from '@/lib/orchestration/privacy/settings-policy';

/**
 * `POST /api/v1/orgs/switch` body.
 *
 * `orgId` is a bare non-empty string, not `cuidSchema`: the install org's id
 * is the literal `'install'` (`INSTALL_ORG_ID`), and it is the org most
 * switches name.
 */
export const switchOrgSchema = z.object({
  /** The org to act in from now on. The caller must be a member. */
  orgId: z.string().min(1, 'Org is required').max(200, 'Org id is too long'),
});

export type SwitchOrgInput = z.infer<typeof switchOrgSchema>;

/**
 * An org id as it appears in a URL segment or a body: the install org's
 * literal `'install'` or a cuid. The shape is `ORG_ID_SHAPE` from
 * `lib/tenancy/resolver.ts` — the one the proxy accepts from a resolver — so
 * a value that passes here is one the proxy would carry in a header.
 */
export const orgIdSchema = z.string().regex(ORG_ID_SHAPE, 'Invalid org id');

/** `[id]` segment of the org routes. */
export const orgIdParamSchema = z.object({ id: orgIdSchema });

/** `[id]/members/[userId]` segments. */
export const orgMemberParamsSchema = z.object({ id: orgIdSchema, userId: cuidSchema });

/**
 * `POST /api/v1/admin/orgs` body — the vendor creating a customer.
 *
 * `ownerUserId` names the founding OWNER in the same write, so the
 * bootstrap arm in `membershipForNewUser` (an org's first non-staff member
 * becomes OWNER) is the fallback rather than the design. Optional because a
 * fork may create the org first and invite its owner into it.
 */
export const createOrgSchema = z.object({
  slug: slugSchema.max(100, 'Slug is too long'),
  name: z.string().trim().min(1, 'Name is required').max(200, 'Name is too long'),
  ownerUserId: cuidSchema.optional(),
});

export type CreateOrgInput = z.infer<typeof createOrgSchema>;

/** One window: a positive whole number of days, or `null` for "keep forever". */
const retentionDays = (label: string, max: number) =>
  z
    .number()
    .int()
    .positive(`${label} must be a positive number of days`)
    .max(max, `${label} must be at most ${max} days`)
    .nullable();

/**
 * The windows an org may name in its slice. `RETENTION_WINDOW_KEYS` in
 * `lib/orchestration/retention.ts` is the same set from the sweep's side, and
 * a test holds the two level.
 */
export const ORG_RETENTION_KEYS = [
  'webhookRetentionDays',
  'webhookDlqRetentionDays',
  'costLogRetentionDays',
  'executionRetentionDays',
  'evaluationRetentionDays',
] as const;

/**
 * The retention windows an org may set for itself (§108 t-713), and the
 * bounds each one is held to — the same bounds the global settings schema
 * applies to its own column, because these values overlay those.
 *
 * **Five keys, not the six on `AiOrchestrationSettings`.** The sixth,
 * `auditLogRetentionDays`, prunes `AiAdminAuditLog` — a system model with no
 * `orgId` — which §108 t-711 moved to the system-scoped sweep. Rows nobody
 * owns cannot be kept per owner, so there is nothing for an org to set. The
 * MCP audit log is the same shape and lives on `McpServerConfig`.
 *
 * Per key: **absent** inherits the global window, and an explicit **`null`**
 * carries whatever `null` already means for that column on the global row.
 *
 * For four of the five that is **keep this class forever**. It is not for
 * `webhookDlqRetentionDays`: `pruneWebhookDeliveries` reads a null DLQ window
 * as "use `webhookRetentionDays`" — the fallback that preserved pre-DLQ
 * behaviour for installs that never set the newer column — so an org that
 * nulls it gets its dead-lettered rows pruned on its *webhook* window, not
 * kept. Saying "null keeps it forever" of all five was wrong in the first
 * draft of this file, and there is no way today to express "prune deliveries
 * but never the DLQ" at either level. Changing that would change the global
 * column's meaning, which is not this task's to do.
 *
 * `.strict()` on both objects: an unknown key here is a typo that would
 * otherwise be written and silently ignored for ever. A fork storing its own
 * slice of `Org.settings` owns its own route for it — this one is the
 * platform's `retention` slice and nothing else.
 */
export const orgRetentionSchema = z
  .object({
    webhookRetentionDays: retentionDays('Webhook retention', 365).optional(),
    webhookDlqRetentionDays: retentionDays('Webhook DLQ retention', 365).optional(),
    costLogRetentionDays: retentionDays('Cost log retention', 365).optional(),
    executionRetentionDays: retentionDays('Execution retention', 3650).optional(),
    evaluationRetentionDays: retentionDays('Evaluation retention', 3650).optional(),
  })
  .strict();

/**
 * One org's slice of `Org.settings`. Every key optional, so the stored object
 * says only what the org has chosen to differ on.
 *
 * Deliberately no coherence refine (`costLogRetentionDays >=
 * executionRetentionDays`) even though the global schema carries one: the pair
 * that governs a prune is the **effective** one — this slice overlaid on the
 * global row — so a rule applied to the slice alone would pass a body that is
 * incoherent once inherited, and refuse one that is coherent. The admin route
 * checks the effective pair, and the sweep warns per org when a later change
 * to the global row makes a stored slice incoherent.
 */
export type OrgRetentionSlice = z.infer<typeof orgRetentionSchema>;

/**
 * A jurisdiction code: where a provider processes data (`AiProviderConfig
 * .jurisdiction`), and what an org's provider policy may restrict to (§120
 * t-742). The operator chooses the vocabulary — `EU`, `US`, `UK`, `EU-DE` —
 * so this checks a shape, not a list. Stored upper-cased, so `eu` and `EU`
 * are one code and a match never turns on case.
 */
export const jurisdictionSchema = z
  .string()
  .trim()
  .regex(
    /^[A-Za-z][A-Za-z0-9-]{0,31}$/,
    'Jurisdiction must be a short code of letters, digits and hyphens, starting with a letter (e.g. EU, US, EU-DE)'
  )
  .transform((code) => code.toUpperCase());

/**
 * A privacy adapter's id, as an org's approval names it (§128 t-1247). The
 * registry decides what an id may be; this bounds what is stored.
 */
const privacyServiceIdSchema = z.string().trim().min(1).max(128);

/**
 * The approved list, folded: duplicates dropped and sorted, so one set has one
 * stored form and a re-save of the same set writes nothing.
 */
const privacyServiceList = z
  .array(privacyServiceIdSchema)
  .max(200, 'At most 200 privacy services')
  .transform((ids) => [...new Set(ids)].sort());

/** An org's jurisdiction restriction: `null` means none. */
const jurisdictionList = z
  .array(jurisdictionSchema)
  .min(1, 'Name at least one jurisdiction, or send null for no restriction')
  .max(50, 'At most 50 jurisdictions')
  .transform((codes) => [...new Set(codes)])
  .nullable();

/**
 * One org's provider policy as STORED in `Org.settings.providers` (§120
 * t-742): the provider rows a platform admin has approved it for, by id, and
 * optionally the jurisdictions it is held to.
 *
 * Providers are global (design Q3), so `approved` is a permission over the
 * operator's provider rows — not a list of the org's own providers. `[]`
 * approves nothing, which is where every org but the install org starts.
 *
 * **Row ids, not slugs.** A slug can be renamed, deleted and re-created by a
 * platform admin, a seed or an import; a grant keyed on it would follow the
 * slug to whatever row holds it next. An id cannot move, so a renamed row
 * keeps its grants and a re-created one starts with none.
 *
 * `jurisdictions`, when present, restricts the approved set further: a
 * provider is permitted only if its recorded jurisdiction is one of them, and
 * a provider with none recorded matches no restriction.
 *
 * `privacyServices` (§128 t-1247) is the outside privacy services — the
 * `external` privacy adapters an app registered — the org is approved for, by
 * adapter id. Absent approves none. The same `jurisdictions` restriction holds
 * them to its countries too. Written by its own route, which leaves `approved`
 * and `jurisdictions` as they were; the providers route leaves it as it was.
 *
 * `.strict()` on read too, deliberately: the read fails closed, and a key it
 * does not know may be a restriction it would otherwise ignore.
 */
export const orgProviderPolicySchema = z
  .object({
    approved: z
      .array(z.string().min(1).max(64))
      .max(200, 'At most 200 providers')
      .transform((ids) => [...new Set(ids)]),
    // Stored without the key when there is no restriction.
    jurisdictions: jurisdictionList.optional(),
    // Stored without the key until a privacy service is first approved.
    privacyServices: z.array(privacyServiceIdSchema).max(200).optional(),
  })
  .strict();

export type OrgProviderPolicy = z.infer<typeof orgProviderPolicySchema>;

/**
 * `PUT /api/v1/admin/orgs/[id]/providers` body: the same policy, naming
 * providers by SLUG, which is what an operator knows them by. The route
 * resolves each slug to its row and stores the ids; an unknown slug is a 400.
 * Duplicates are folded on the way in.
 *
 * **`jurisdictions` is required**, as a list or `null`. A PUT replaces the
 * whole policy, so an optional key would let a caller who meant only to add a
 * provider silently lift the org's jurisdiction restriction — a write that
 * widens what an org's data may reach must say so.
 */
export const orgProviderPolicyInputSchema = z
  .object({
    approved: z
      .array(slugSchema.max(50, 'Provider slug must be less than 50 characters'))
      .max(200, 'At most 200 providers')
      .transform((slugs) => [...new Set(slugs)]),
    jurisdictions: jurisdictionList,
  })
  .strict();

export type OrgProviderPolicyInput = z.infer<typeof orgProviderPolicyInputSchema>;

/**
 * `PUT /api/v1/admin/orgs/[id]/privacy-services` body (§128 t-1247): the
 * outside privacy services the org is approved for, by adapter id. Replaces
 * the list; `[]` revokes every approval. Whether each id names a registered
 * `external` adapter is the route's check, not this schema's.
 */
export const orgPrivacyServicesInputSchema = z.object({ approved: privacyServiceList }).strict();

export type OrgPrivacyServicesInput = z.infer<typeof orgPrivacyServicesInputSchema>;

/**
 * One org's caps as STORED in `Org.settings.quotas` (§110 t-788).
 *
 * `monthlyBudgetUsd` is the most the org's AI calls may cost in a UTC
 * calendar month, checked by `checkBudget()` beside the agent's own budget and
 * the global cap — which stays install-wide and sits above every org's.
 * Absent means no org cap. Zero is allowed and blocks every paid call, as it
 * does for the global cap, whose bounds these mirror.
 *
 * `requestsPerMinute` is how many API requests the org's callers may make
 * between them in a minute, counted by the rate-limit middleware on top of
 * each caller's own limit (`lib/security/org-request-cap.ts`, §110 t-789).
 * Absent means no org cap. At least 1: an org that should make no requests is
 * suspended, not capped. The upper bound is a sanity limit on a typo, not a
 * cost: the window is two counters whatever the cap.
 *
 * Every key optional, so the slice can take more caps without a stored value
 * going stale. `.strict()` on write: an unknown key is
 * a typo that would be stored and never enforced. The read in
 * `lib/tenancy/org-settings.ts` goes key by key instead, so one unreadable key
 * does not discard the rest.
 */
export const orgQuotasSchema = z
  .object({
    monthlyBudgetUsd: z
      .number()
      .nonnegative('Monthly budget must be zero or positive')
      .max(1_000_000, 'Monthly budget must be at most $1,000,000')
      .optional(),
    requestsPerMinute: z
      .number()
      .int('Requests per minute must be a whole number')
      .min(1, 'Requests per minute must be at least 1')
      .max(100_000, 'Requests per minute must be at most 100,000')
      .optional(),
  })
  .strict();

export type OrgQuotas = z.infer<typeof orgQuotasSchema>;

/** The caps an org's `quotas` slice may name, for the per-key read. */
export const ORG_QUOTA_KEYS = ['monthlyBudgetUsd', 'requestsPerMinute'] as const;

/**
 * An entitlement switch's key (§135 t-1033): lower-case words joined by
 * underscores, starting with a letter, such as `lead_gen`. It is what is
 * stored on an org and what a surface will name to require it, so it is the
 * one spelling that must not change once orgs hold it.
 */
export const ENTITLEMENT_KEY_PATTERN = /^[a-z][a-z0-9_]{0,47}$/;

export const entitlementKeySchema = z
  .string()
  .regex(
    ENTITLEMENT_KEY_PATTERN,
    'A switch key is lower-case letters, digits and underscores, starting with a letter, at most 48 characters'
  );

/**
 * The most switches an app may register, and so the most one change may set
 * on, or off. A sanity limit, not a product limit.
 */
export const MAX_ORG_ENTITLEMENT_SWITCHES = 100;

/**
 * The most keys one org may hold in each stored list: room for every
 * registered switch and for keys kept after an app stopped registering them,
 * which every save keeps. A sanity limit on a bad write.
 */
const MAX_STORED_ENTITLEMENT_KEYS = 1000;

/** Sorted and without duplicates; the limit counts what is left. */
const entitlementKeyList = (max: number) =>
  z
    .array(entitlementKeySchema)
    .max(MAX_STORED_ENTITLEMENT_KEYS * 2, 'Too many switches')
    .transform((keys) => [...new Set(keys)].sort())
    .refine((keys) => keys.length <= max, `At most ${max} switches`);

const noKeyBothOnAndOff = (value: { on: string[]; off: string[] }) =>
  !value.on.some((key) => value.off.includes(key));
const BOTH_ON_AND_OFF = { message: 'A switch cannot be both on and off', path: ['off'] };

/**
 * One org's switches as STORED in `Org.settings.entitlements` (§135 t-1033):
 * the keys set on and the keys set off. A key in neither has not been set on
 * this org, so it gets that switch's `whenNothingSet`, which is a different
 * answer from a key set off. Recording both is what lets a switch an app
 * registers later reach an org that was saved before it existed. Each list is
 * kept sorted and without duplicates, so two writes of the same set store the
 * same value, and no key is in both.
 */
export const orgEntitlementsSchema = z
  .object({
    on: entitlementKeyList(MAX_STORED_ENTITLEMENT_KEYS),
    off: entitlementKeyList(MAX_STORED_ENTITLEMENT_KEYS),
  })
  .strict()
  .refine(noKeyBothOnAndOff, BOTH_ON_AND_OFF);

export type OrgEntitlements = z.infer<typeof orgEntitlementsSchema>;

/**
 * `PATCH /api/v1/admin/orgs/[id]/entitlements` body: the registered switches
 * to set on and to set off. A switch named in neither is left as it is, so a
 * caller never turns off a switch it did not know about (one registered after
 * its form loaded, or by a newer build during a deploy). Both keys are
 * required, and empty lists change nothing.
 */
export const orgEntitlementsInputSchema = z
  .object({
    on: entitlementKeyList(MAX_ORG_ENTITLEMENT_SWITCHES),
    off: entitlementKeyList(MAX_ORG_ENTITLEMENT_SWITCHES),
  })
  .strict()
  .refine(noKeyBothOnAndOff, BOTH_ON_AND_OFF);

export type OrgEntitlementsInput = z.infer<typeof orgEntitlementsInputSchema>;

/**
 * `PATCH /api/v1/admin/orgs/[id]/plan` (§139 t-1093): the plan to put the org
 * on, by key, or `null` to take it off its hand-assigned plan.
 */
export const orgPlanInputSchema = z.object({ planKey: entitlementKeySchema.nullable() }).strict();

/**
 * `POST /api/v1/orgs/[id]/billing/checkout` (§139 t-1094): the plan the org's
 * owner is buying, by key.
 */
export const billingCheckoutInputSchema = z.object({ planKey: entitlementKeySchema }).strict();

/**
 * A meter's key (§135 t-1035): the same spelling as a switch key, such as
 * `completed_conversations`. It is what an org's limit is stored under, so it
 * must not change once orgs hold a limit for it.
 */
export const meterKeySchema = z
  .string()
  .regex(
    ENTITLEMENT_KEY_PATTERN,
    'A meter key is lower-case letters, digits and underscores, starting with a letter, at most 48 characters'
  );

/** The most meters an app may register. A sanity limit, not a product limit. */
export const MAX_METERS = 50;

/** The largest limit a meter may have: a sanity bound on a typo, not a plan. */
export const MAX_METER_LIMIT = 1_000_000_000;

/**
 * One meter's limit: how many the org may have within the meter's window.
 * Zero is allowed and refuses the first one.
 */
export const meterLimitSchema = z
  .number()
  .int('A limit must be a whole number')
  .min(0, 'A limit must be zero or more')
  .max(MAX_METER_LIMIT, 'A limit must be at most 1,000,000,000');

/**
 * The limits stored for one org, `Org.settings.quotas.meters` (§135 t-1035):
 * meter key → limit. A meter with no entry has no limit. Bounded by a sanity
 * limit on stored keys, since keys for meters an app no longer registers are
 * kept by every save.
 */
const MAX_STORED_METER_LIMITS = 1000;

export const orgMeterLimitsSchema = z
  .record(meterKeySchema, meterLimitSchema)
  .refine(
    (limits) => Object.keys(limits).length <= MAX_STORED_METER_LIMITS,
    'Too many meter limits'
  );

export type OrgMeterLimits = z.infer<typeof orgMeterLimitsSchema>;

/**
 * `PATCH /api/v1/admin/orgs/[id]/meters` body: the limits to set, by meter
 * key, `null` to clear one. A meter not named is left as it is, so a caller
 * never clears a limit it did not know about. At least one key.
 */
export const orgMeterLimitsInputSchema = z
  .object({
    limits: z
      .record(meterKeySchema, meterLimitSchema.nullable())
      .refine((limits) => Object.keys(limits).length > 0, 'Name at least one meter')
      // Clearing names kept keys too, so the bound is what can be stored; a
      // limit set on a key nothing registers is refused by the route.
      .refine(
        (limits) => Object.keys(limits).length <= MAX_STORED_METER_LIMITS,
        `At most ${MAX_STORED_METER_LIMITS} meters`
      ),
  })
  .strict();

export type OrgMeterLimitsInput = z.infer<typeof orgMeterLimitsInputSchema>;

/** The kinds of name an org may protect: people and organisations (§127, t-1010). */
export const ORG_PROTECTED_TERM_TYPES = ['PERSON', 'ORG'] as const;

/** The most terms one org may protect. Tier B's cost does not multiply by them. */
export const MAX_ORG_PROTECTED_TERMS = 500;

/** A protected term's length bounds: tier B skips anything under three characters. */
export const ORG_PROTECTED_TERM_MIN_LENGTH = 3;
export const ORG_PROTECTED_TERM_MAX_LENGTH = 200;

/**
 * One name an org wants masked in every LLM call it makes: a client, a member
 * of staff, a project codename that is a person's name. Tier B
 * (`core.known-values`) finds it and the ways people write it, by its type.
 * At least three characters, because tier B skips anything shorter.
 */
export const orgProtectedTermSchema = z
  .object({
    value: z
      .string()
      .trim()
      .min(
        ORG_PROTECTED_TERM_MIN_LENGTH,
        `A protected term needs at least ${ORG_PROTECTED_TERM_MIN_LENGTH} characters`
      )
      .max(
        ORG_PROTECTED_TERM_MAX_LENGTH,
        `A protected term must be at most ${ORG_PROTECTED_TERM_MAX_LENGTH} characters`
      ),
    type: z.enum(ORG_PROTECTED_TERM_TYPES),
  })
  .strict();

export type OrgProtectedTerm = z.infer<typeof orgProtectedTermSchema>;

/**
 * One org's LLM privacy settings, as stored in `Org.settings.privacy` and as
 * `PUT /api/v1/admin/orgs/[id]/privacy` takes them (§127, t-1010).
 *
 * - `minimumMode` — the mode every call made for this org runs at least at.
 *   It only tightens the install's mode and an agent's: the strictest of the
 *   three applies. `null` sets no minimum. `off` is not a choice, because a
 *   minimum of `off` says nothing.
 * - `protectedTerms` — names always masked. The same name twice (ignoring
 *   case) is kept once.
 *
 * Both keys are required on a PUT, as `jurisdictions` is on the provider
 * policy: a replace that left one out would silently drop it. `.strict()`
 * on read too, and the read fails closed (`readOrgPrivacy`): a key it does
 * not know may be a protection it would otherwise ignore.
 */
export const orgPrivacySettingsSchema = z
  .object({
    minimumMode: z.enum(PRIVACY_TIGHTENING_MODES).nullable(),
    protectedTerms: z
      .array(orgProtectedTermSchema)
      .max(MAX_ORG_PROTECTED_TERMS, `At most ${MAX_ORG_PROTECTED_TERMS} protected terms`)
      .transform((terms) => {
        const seen = new Set<string>();
        return terms.filter((term) => {
          const key = `${term.type}:${term.value.toLowerCase()}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      }),
  })
  .strict();

export type OrgPrivacySettings = z.infer<typeof orgPrivacySettingsSchema>;

/**
 * The platform-owned slices of `Org.settings` a PATCH may write.
 *
 * `retention: null` removes the slice, so the org inherits every global
 * window again. Omitting `retention` leaves the stored slice alone, and any
 * other key a fork keeps in `settings` is preserved either way — the write
 * replaces this slice rather than merging into unknown JSON. `quotas` follows
 * the same rules; at `multi` only the install org may write it (the route
 * enforces that), so an org's own admins cannot raise their own cap.
 */
export const orgSettingsPatchSchema = z
  .object({
    retention: orgRetentionSchema.nullable().optional(),
    quotas: orgQuotasSchema.nullable().optional(),
  })
  .strict()
  .refine((settings) => Object.keys(settings).length > 0, {
    message: 'Settings must name at least one slice',
  });

export type OrgSettingsPatch = z.infer<typeof orgSettingsPatchSchema>;

/**
 * `PATCH /api/v1/admin/orgs/[id]` body — rename, re-slug, suspend, reinstate,
 * or set the org's own retention windows or caps. At least one key; the route refuses
 * an empty object.
 */
export const updateOrgSchema = z
  .object({
    name: z.string().trim().min(1, 'Name cannot be empty').max(200, 'Name is too long').optional(),
    slug: slugSchema.max(100, 'Slug is too long').optional(),
    status: z.enum(ORG_STATUSES).optional(),
    settings: orgSettingsPatchSchema.optional(),
  })
  .refine((body) => Object.keys(body).length > 0, {
    message: 'At least one field must be provided',
  });

export type UpdateOrgInput = z.infer<typeof updateOrgSchema>;

/** `POST /api/v1/orgs/[id]/members` body — add an existing user. */
/**
 * The named admin tiers a MEMBER is granted (t-1123): tier names as
 * `registerAdminTier()` takes them. Whether each is registered and grantable
 * is the lifecycle's check (`setMemberTiers`), which names any that is not.
 */
export const orgTierListSchema = z
  .array(z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/, 'Not a tier name'))
  .max(32);

export const addOrgMemberSchema = z.object({
  userId: cuidSchema,
  /** Defaults to MEMBER. Refused on the install org, whose roles follow the platform role. */
  role: z.enum(ORG_ROLES).optional(),
  /** Named tiers granted with the membership (t-1123); written only beside a MEMBER. */
  tiers: orgTierListSchema.optional(),
});

export type AddOrgMemberInput = z.infer<typeof addOrgMemberSchema>;

/** `PATCH /api/v1/orgs/[id]/members/[userId]` body. */
export const updateOrgMemberSchema = z.object({
  role: z.enum(ORG_ROLES),
});

export type UpdateOrgMemberInput = z.infer<typeof updateOrgMemberSchema>;

/** `PUT /api/v1/orgs/[id]/members/[userId]/tiers` body (t-1123). An empty list removes the grant. */
export const setOrgMemberTiersSchema = z.object({
  tiers: orgTierListSchema,
});

export type SetOrgMemberTiersInput = z.infer<typeof setOrgMemberTiersSchema>;

/**
 * `POST /api/v1/orgs/[id]/invitations` body (§111 t-813). No platform role and
 * no org: the invitee joins the org the URL names, as a platform USER. Keys
 * outside the schema are dropped, so a `role` sent here sets nothing.
 */
type InviteOrgMemberShape = {
  name: z.ZodString;
  email: z.ZodString;
  orgRole: z.ZodOptional<z.ZodEnum<{ [K in (typeof ORG_ROLES)[number]]: K }>>;
  tiers: z.ZodOptional<typeof orgTierListSchema>;
};

/** The invitation body, with its messages from `t` (§138 t-1074): the form passes its translator. */
export function createInviteOrgMemberSchema(t: ValidationT): z.ZodObject<InviteOrgMemberShape> {
  return z.object({
    name: z.string().trim().min(1, t('nameRequired')).max(100, t('nameTooLong')),
    email: createEmailSchema(t),
    /** Absent ⇒ MEMBER on acceptance. OWNER needs the inviter's owner standing. */
    orgRole: z.enum(ORG_ROLES).optional(),
    /**
     * Named tiers the invitee holds once they join (t-1123). A MEMBER
     * invitation only; absent on a resend ⇒ the pending invitation's.
     */
    tiers: orgTierListSchema.optional(),
  });
}
export const inviteOrgMemberSchema = createInviteOrgMemberSchema(englishValidation);

export type InviteOrgMemberInput = z.infer<typeof inviteOrgMemberSchema>;

/**
 * How long a support grant runs when the OWNER names no duration, and the
 * longest it may run (§121 t-823). Bounded so consent stays fresh: a longer
 * need is a new grant with a new reason, not one open-ended one.
 */
export const SUPPORT_GRANT_DEFAULT_HOURS = 24;
export const SUPPORT_GRANT_MAX_HOURS = 7 * 24;

/**
 * `POST /api/v1/orgs/[id]/support-grants` body — the org's OWNER consenting
 * to vendor support acting inside the org. The reason is required: it is the
 * record of what the org agreed to, and the vendor reads it on entry.
 */
type CreateSupportGrantShape = {
  level: z.ZodOptional<z.ZodEnum<{ [K in (typeof SUPPORT_GRANT_LEVELS)[number]]: K }>>;
  reason: z.ZodString;
  durationHours: z.ZodOptional<z.ZodNumber>;
};

/** The grant body, with its messages from `t` (§138 t-1074): the form passes its translator. */
export function buildSupportGrantSchema(t: ValidationT): z.ZodObject<CreateSupportGrantShape> {
  return z.object({
    /** Absent ⇒ ADMIN (ruling 2): the OWNER restricts by choosing READ_ONLY. */
    level: z.enum(SUPPORT_GRANT_LEVELS).optional(),
    reason: z
      .string()
      .trim()
      .min(1, t('supportReasonRequired'))
      .max(1000, t('supportReasonTooLong')),
    durationHours: z
      .number()
      .int(t('durationWhole'))
      .min(1, t('durationTooShort'))
      .max(SUPPORT_GRANT_MAX_HOURS, t('durationTooLong', { max: String(SUPPORT_GRANT_MAX_HOURS) }))
      .optional(),
  });
}
export const createSupportGrantSchema = buildSupportGrantSchema(englishValidation);

export type CreateSupportGrantInput = z.infer<typeof createSupportGrantSchema>;

/** `[id]/support-grants/[grantId]` segments. */
export const supportGrantParamsSchema = z.object({ id: orgIdSchema, grantId: cuidSchema });

/**
 * `GET /api/v1/orgs/[id]/support-grants/activity` query (§121 t-825): the
 * audit rows made under the org's grants, newest first, optionally one grant's.
 */
export const listSupportActivityQuerySchema = paginationQuerySchema.extend({
  limit: z.coerce.number().int().positive().max(100).default(50),
  grantId: cuidSchema.optional(),
});

/**
 * `GET /api/v1/orgs/[id]/audit-log` query (t-1005): the org's own admin
 * history, newest first.
 */
export const listOrgAuditLogQuerySchema = paginationQuerySchema.extend({
  limit: z.coerce.number().int().positive().max(100).default(50),
  /** One person's actions. */
  userId: z.string().trim().min(1).max(100).optional(),
  /** Comma-separated entity types, e.g. `agent,workflow`; at most 20. */
  entityType: z
    .string()
    .max(1000)
    .transform((value) =>
      value
        .split(',')
        .map((type) => type.trim())
        .filter((type) => type.length > 0)
    )
    .pipe(z.array(z.string().max(100)).max(20))
    // `?entityType=` (an empty selection) is no filter, not an empty one.
    .transform((types) => (types.length > 0 ? types : undefined))
    .optional(),
});

/** A reference as someone types it back: any case, the hyphen optional. */
const errorReferenceInput = z
  .string()
  .trim()
  .max(20)
  .transform((value) => {
    const letters = value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    return `${letters.slice(0, 4)}-${letters.slice(4)}`;
  })
  .refine(isErrorReference, 'That is not a reference');

/** An empty filter (`?area=`) is no filter. */
const optionalFilter = z
  .string()
  .trim()
  .max(100)
  .transform((value) => value || undefined)
  .optional();

/**
 * `GET /api/v1/orgs/[id]/problems` query (t-1269): the org's own failures,
 * newest first. Every filter only narrows.
 */
export const listOrgProblemsQuerySchema = paginationQuerySchema.extend({
  limit: z.coerce.number().int().positive().max(100).default(50),
  area: optionalFilter,
  code: optionalFilter,
  /** One person's failures. */
  userId: optionalFilter,
  reference: errorReferenceInput.optional(),
  /** Failures at or after this time, and before that one. ISO 8601. */
  from: z.iso.datetime({ offset: true }).pipe(z.coerce.date()).optional(),
  to: z.iso.datetime({ offset: true }).pipe(z.coerce.date()).optional(),
});

/** `GET /api/v1/admin/problems` query (t-1269): one reference, in every org. */
export const findProblemsQuerySchema = paginationQuerySchema.extend({
  limit: z.coerce.number().int().positive().max(100).default(50),
  reference: errorReferenceInput,
});

/** `[id]/provider-keys/[providerId]` segments (§137 t-1045). */
export const providerKeyParamsSchema = z.object({ id: orgIdSchema, providerId: cuidSchema });

/**
 * The longest AI key accepted, here and by the store
 * (`lib/orchestration/llm/org-provider-keys.ts` reads it from this file, so
 * the form, the route and the store have one limit).
 */
export const PROVIDER_KEY_MAX_LENGTH = 1024;

/**
 * Anything but printable ASCII: a space, a line break, a zero-width space or
 * any other character pasted in from a document. Vendor keys are printable
 * ASCII, and a header value cannot carry most of the rest, so a key holding one
 * would fail at the vendor client as if the vendor had refused it. One
 * pattern for the form, the route and the store.
 */
export const KEY_DISALLOWED_CHARACTER = /[^\x21-\x7e]/;

/**
 * `PUT /api/v1/orgs/[id]/provider-keys/[providerId]` body (§137 t-1045): the
 * key to save, or to replace the saved one with. Surrounding spaces and line
 * breaks from a paste are trimmed; anything inside the key that is not
 * printable ASCII is refused, since no vendor key has it.
 */
/** The key body, with its messages from `t` (§138 t-1074): the form passes its translator. */
export function createSaveProviderKeySchema(t: ValidationT): z.ZodObject<{ apiKey: z.ZodString }> {
  return z.object({
    apiKey: z
      .string()
      .trim()
      .min(1, t('providerKeyRequired'))
      .max(
        PROVIDER_KEY_MAX_LENGTH,
        t('providerKeyTooLong', { max: String(PROVIDER_KEY_MAX_LENGTH) })
      )
      .refine((key) => !KEY_DISALLOWED_CHARACTER.test(key), {
        message: t('providerKeyBadCharacter'),
      }),
  });
}
export const saveProviderKeySchema = createSaveProviderKeySchema(englishValidation);

// ── Subdomains (§140 t-1136) ────────────────────────────────────────────

/**
 * A subdomain name as a request carries it. Only a bound on its length: the
 * format is one of the name rules (`lib/tenancy/subdomain-names.ts`), which
 * a claim applies in order, so a malformed name is refused as "not allowed"
 * like any other, rather than told apart by a validation error.
 */
export const subdomainNameInputSchema = z.string().max(253, 'Name is too long');

/** `POST /api/v1/orgs/[id]/subdomains` body. */
export const claimSubdomainSchema = z.object({ name: subdomainNameInputSchema });

/** `[id]/subdomains/[subdomainId]` segments. */
export const orgSubdomainParamsSchema = z.object({ id: orgIdSchema, subdomainId: cuidSchema });

/** `PATCH /api/v1/orgs/[id]/subdomains/[subdomainId]` body: make it the primary. */
export const updateSubdomainSchema = z.object({ primary: z.literal(true) });

/** `/api/v1/admin/subdomains/[subdomainId]/*` segment. */
export const subdomainIdParamSchema = z.object({ subdomainId: cuidSchema });

/**
 * `GET /api/v1/admin/subdomains` query: the review queue unless `status=LIVE`,
 * across every org unless `orgId` names one.
 */
export const listStaffSubdomainsQuerySchema = paginationQuerySchema.extend({
  status: z.enum(['HELD_FOR_REVIEW', 'LIVE']).default('HELD_FOR_REVIEW'),
  orgId: orgIdSchema.optional(),
});

/** `POST /api/v1/admin/subdomains/[subdomainId]/refuse` body: why, for the audit log. */
export const refuseSubdomainSchema = z.object({
  reason: z.string().trim().min(1, 'Say why the name is refused').max(500, 'Reason is too long'),
});

/** `POST /api/v1/admin/subdomains/blocked` body. */
export const blockSubdomainNameSchema = z.object({
  name: subdomainNameInputSchema,
  reason: z.string().trim().min(1, 'Say why the name is blocked').max(500, 'Reason is too long'),
});

/** `/api/v1/admin/subdomains/{blocked,holds}/[name]` segment. */
export const subdomainNameParamSchema = z.object({ name: subdomainNameInputSchema.min(1) });
