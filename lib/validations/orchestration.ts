/**
 * Agent Orchestration Validation Schemas
 *
 * Zod schemas for all orchestration operations including agent management,
 * capability configuration, workflow definitions, chat, knowledge base,
 * evaluation, cost tracking, and provider configuration.
 */

import { z } from 'zod';
import {
  isHalfPrice,
  missingPriceField,
  PRICE_PAIR_MESSAGE,
  splitPriceSchema,
} from '@/lib/validations/model-pricing';
import {
  paginationQuerySchema,
  cuidSchema,
  slugSchema,
  queryBooleanSchema,
  capabilityScopeSchema,
} from '@/lib/validations/common';
import { logger } from '@/lib/logging';
import { providerToolsSchema } from '@/lib/orchestration/llm/model-params';
import { BINDING_OWNERS } from '@/lib/orchestration/agents/binding-owner';
import { checkSafeProviderUrl, isSafeProviderUrl } from '@/lib/security/safe-url';
import { KNOWN_STEP_TYPES, MODEL_CAPABILITIES, TASK_TYPES } from '@/types/orchestration';
import { validateTaskDefaults } from '@/lib/orchestration/llm/model-registry';
import {
  MAX_STOP_SEQUENCES,
  REASONING_EFFORTS,
  SERVICE_TIERS,
  VERBOSITIES,
} from '@/lib/orchestration/llm/types';
import { reviewSchemaSchema } from '@/lib/orchestration/review-schema/types';
import { provenanceItemArraySchema } from '@/lib/orchestration/provenance/types';
import { validateScopes, listValidApiKeyScopes } from '@/lib/auth/api-key-scopes';
import { jurisdictionSchema, orgIdSchema } from '@/lib/validations/tenancy';
import { parseRetirementDate } from '@/lib/orchestration/model-lifecycle/state';
import {
  CONFIDENTIAL_POLICIES_BY_STRICTNESS,
  ENTITY_TYPE_PATTERN,
  PRIVACY_MODES_BY_STRICTNESS,
} from '@/lib/privacy/adapters/types';
import {
  CONFIDENTIAL_TIGHTENING_POLICIES,
  EMBEDDINGS_POLICIES,
  PRIVACY_MODES_AVAILABLE,
  PRIVACY_TIGHTENING_MODES,
} from '@/lib/orchestration/privacy/settings-policy';

// ============================================================================
// Shared Schemas
// ============================================================================

/**
 * A capability's approval timeout, in ms: a whole number up to one hour. The
 * create and update schemas use it, and so does the capability form, which
 * checks it only while approval is on (t-1031).
 */
export const approvalTimeoutMsSchema = z
  .number()
  .int('Approval timeout must be an integer')
  .positive('Approval timeout must be positive')
  .max(3_600_000, 'Approval timeout must be at most 1 hour');

/** Valid agent visibility values */
export const agentVisibilitySchema = z.enum(['internal', 'public', 'invite_only']);

/** Reusable metadata schema — safe primitive values only */
const metadataSchema = z
  .record(z.string().max(100), z.union([z.string().max(5000), z.number(), z.boolean(), z.null()]))
  .refine((obj) => Object.keys(obj).length <= 100, {
    message: 'Metadata cannot have more than 100 keys',
  })
  .optional();

/**
 * Runtime validator for `AiCapability.functionDefinition` JSON column reads.
 * Used by the capability dispatcher / registry to parse the Prisma `Json`
 * value into a trusted `CapabilityFunctionDefinition` rather than
 * blind-casting. Malformed rows are logged and skipped at the call site.
 */
export const capabilityFunctionDefinitionSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  parameters: z.record(z.string(), z.unknown()),
});

// ============================================================================
// Agent Schemas
// ============================================================================

/**
 * Create agent field shape (POST /api/v1/admin/orchestration/agents). Exported
 * as a bare `z.object` (without the keyword-mode refinement) so its field set is
 * introspectable for the registry parity test. `createAgentSchema` below wraps it.
 */
/**
 * Model parameters past temperature / max tokens / reasoning effort
 * (`LlmOptions`), on an agent and on an `llm_call` step. Each is sent only
 * to models that take it and dropped, never a 400, elsewhere. Null or absent
 * leaves the provider's default.
 */
export const modelParamFields = {
  stopSequences: z
    .array(
      z
        .string()
        .max(200)
        // Anthropic refuses a stop sequence that is only whitespace.
        .refine((stop) => stop.trim().length > 0, 'A stop sequence needs a visible character')
    )
    .max(MAX_STOP_SEQUENCES, `At most ${MAX_STOP_SEQUENCES} stop sequences`)
    .optional(),
  topP: z
    .number()
    .min(0, 'Top P must be at least 0')
    .max(1, 'Top P must be at most 1')
    .nullable()
    .optional(),
  verbosity: z.enum(VERBOSITIES).nullable().optional(),
  parallelToolCalls: z.boolean().nullable().optional(),
  serviceTier: z.enum(SERVICE_TIERS).nullable().optional(),
};

/**
 * Tools the provider runs itself (`AiAgent.providerTools`), on an agent only:
 * an `llm_call` step has no setting for them. Null turns them all off.
 */
export const agentProviderToolsField = {
  providerTools: providerToolsSchema.nullable().optional(),
};

export const createAgentObjectSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Name is required')
    .max(100, 'Name must be less than 100 characters'),

  slug: slugSchema.pipe(z.string().max(100, 'Slug must be less than 100 characters')),

  /**
   * Discriminator: `chat` (default) for end-user-facing agents, `judge`
   * for evaluation judges driven by the worker. Mutually exclusive — a
   * chat agent never appears in the judge picker and vice versa.
   */
  kind: z.enum(['chat', 'judge']).default('chat'),

  description: z
    .string()
    .trim()
    .min(1, 'Description is required')
    .max(5000, 'Description must be less than 5000 characters'),

  systemInstructions: z
    .string()
    .min(1, 'System instructions are required')
    .max(50000, 'System instructions must be less than 50000 characters'),

  model: z.string().min(1, 'Model is required').max(100, 'Model must be less than 100 characters'),

  // No `.default()`, deliberately — `model` above has never had one either,
  // and the asymmetry was the bug. A create that omits `provider` used to be
  // written as an EXPLICIT `agent.provider` of 'anthropic', and
  // `resolveAgentProviderAndModel` never re-filters an explicit provider
  // because it is meant to be an operator's recorded decision. So on an
  // install whose eligibility rule forbids anthropic, a scripted or CLI-authored
  // create — the path `<CliAuthoringHint resource="agents" />` sends operators
  // down — silently pinned a forbidden provider forever. Requiring the field
  // makes the caller state its choice instead of inheriting ours. This is the
  // same defect the agent form carried in its `defaultValues`, at the boundary
  // the tenancy design record's Q15 row names as the other half: "nor writes
  // that bypass the form".
  provider: z
    .string()
    .min(1, 'Provider is required')
    .max(50, 'Provider must be less than 50 characters'),

  fallbackProviders: z
    .array(z.string().max(50, 'Provider slug must be less than 50 characters'))
    .max(5, 'At most 5 fallback providers')
    .default([]),

  providerConfig: z.record(z.string(), z.unknown()).optional(),

  temperature: z
    .number()
    .min(0, 'Temperature must be at least 0')
    .max(2, 'Temperature must be at most 2')
    .default(0.7),

  maxTokens: z
    .number()
    .int('Max tokens must be an integer')
    .min(1, 'Max tokens must be at least 1')
    .max(200000, 'Max tokens must be at most 200000')
    .default(4096),

  // Reasoning-effort bucket. Honoured only by reasoning-capable models
  // (OpenAI o-series / gpt-5, Anthropic Claude 4 thinking). Silently
  // dropped by other models. Null / undefined = use provider default.
  reasoningEffort: z.enum(REASONING_EFFORTS).nullable().optional(),

  ...modelParamFields,
  ...agentProviderToolsField,

  monthlyBudgetUsd: z
    .number()
    .positive('Monthly budget must be positive')
    .max(10000, 'Monthly budget must be at most $10,000')
    .optional(),

  // Per-turn cost cap (USD) for chat — runaway-loop guard from
  // improvement #39. Null inherits from
  // AiOrchestrationSettings.defaultMaxCostPerTurnUsd; null there
  // means no per-turn cap (monthly budget still applies). Min 0.01
  // rejects an accidental 0 which would silently block every turn.
  maxCostPerTurnUsd: z
    .number()
    .min(0.01, 'Per-turn cap must be at least $0.01')
    .max(10000, 'Per-turn cap must be at most $10,000')
    .nullable()
    .optional(),

  metadata: metadataSchema,

  rateLimitRpm: z
    .number()
    .int('Rate limit must be an integer')
    .min(1, 'Rate limit must be at least 1 RPM')
    .max(10000, 'Rate limit must be at most 10,000 RPM')
    .nullable()
    .optional(),

  inputGuardMode: z.enum(['log_only', 'warn_and_continue', 'block']).nullable().optional(),
  outputGuardMode: z.enum(['log_only', 'warn_and_continue', 'block']).nullable().optional(),
  citationGuardMode: z.enum(['log_only', 'warn_and_continue', 'block']).nullable().optional(),
  privacyMode: z.enum(PRIVACY_TIGHTENING_MODES).nullable().optional(),
  privacyConfidentialPersonal: z.enum(CONFIDENTIAL_TIGHTENING_POLICIES).nullable().optional(),
  privacyConfidentialCommercial: z.enum(CONFIDENTIAL_TIGHTENING_POLICIES).nullable().optional(),
  maxHistoryTokens: z
    .number()
    .int('Max history tokens must be an integer')
    .min(1000, 'Max history tokens must be at least 1000')
    .max(2000000, 'Max history tokens must be at most 2,000,000')
    .nullable()
    .optional(),
  maxHistoryMessages: z
    .number()
    .int('Memory length must be an integer')
    .min(0, 'Memory length must be at least 0')
    .max(500, 'Memory length must be at most 500')
    .nullable()
    .optional(),
  retentionDays: z
    .number()
    .int('Retention days must be an integer')
    .min(1, 'Retention days must be at least 1')
    .max(3650, 'Retention days must be at most 3650')
    .nullable()
    .optional(),

  visibility: agentVisibilitySchema.default('internal'),

  knowledgeRetrievalMode: z
    .enum(['model', 'first_turn', 'every_turn', 'keywords'])
    .default('model'),
  knowledgeTriggerKeywords: z
    .array(z.string().min(1).max(100))
    .max(50, 'At most 50 trigger keywords')
    .default([]),

  topicBoundaries: z.array(z.string().max(200)).max(50, 'At most 50 topic boundaries').default([]),

  brandVoiceInstructions: z
    .string()
    .max(10000, 'Brand voice instructions must be less than 10,000 characters')
    .nullable()
    .optional(),

  // Agent-profile inheritance — see lib/orchestration/agents/resolve-effective-prompt.ts.
  profileId: cuidSchema.nullable().optional(),
  persona: z
    .string()
    .max(50000, 'Persona must be less than 50,000 characters')
    .nullable()
    .optional(),
  guardrails: z
    .string()
    .max(10000, 'Guardrails must be less than 10,000 characters')
    .nullable()
    .optional(),
  personaMode: z.enum(['override', 'append']).default('override'),
  voiceMode: z.enum(['override', 'append']).default('override'),
  guardrailsMode: z.enum(['override', 'append']).default('override'),

  enableVoiceInput: z.boolean().default(false),

  enableImageInput: z.boolean().default(false),

  enableDocumentInput: z.boolean().default(false),

  // §129 t-1259: send an attachment the privacy layer cannot read as uploaded
  // (under `pseudonymise` / `redact`) instead of ending the turn.
  sendUncheckedAttachments: z.boolean().default(false),

  // Advisory honesty flag — when true the agent's stored instruction fields
  // are not sent to the model (the prompt is built in app code per call).
  // App-populated, behaviour-neutral. See AiAgent.runtimePromptManaged.
  runtimePromptManaged: z.boolean().default(false),
  runtimePromptNote: z
    .string()
    .max(2000, 'Runtime prompt note must be less than 2,000 characters')
    .nullable()
    .optional(),

  isActive: z.boolean().default(true),
});

/**
 * Create agent schema (POST /api/v1/admin/orchestration/agents) — the field
 * shape plus the keyword-mode cross-field check.
 */
export const createAgentSchema = createAgentObjectSchema.superRefine((data, ctx) => {
  // mode='keywords' with an empty keyword list silently degrades to the
  // model-decides path at runtime — operators see "Force on keywords" but get
  // no forced retrieval. Require at least one trigger when the mode is set.
  if (
    data.knowledgeRetrievalMode === 'keywords' &&
    (!data.knowledgeTriggerKeywords || data.knowledgeTriggerKeywords.length === 0)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['knowledgeTriggerKeywords'],
      message: 'Add at least one trigger keyword when retrieval mode is "keywords".',
    });
  }
});

/**
 * Update agent field shape (PATCH /api/v1/admin/orchestration/agents/[id]).
 *
 * Exported as a bare `z.object` (without the cross-field refinement) so other
 * call sites can reuse its per-field validators — notably the version-restore
 * route, which validates a stored snapshot against the same rules a PATCH uses.
 * `updateAgentSchema` below wraps it with the keyword-mode refinement.
 */
export const updateAgentObjectSchema = z.object({
  /**
   * Who decides a platform agent's provider and model (t-798): `'platform'`
   * hands them back to the platform's pick, `'org'` keeps them as they are.
   * Nullable so an echo of what GET returned validates; the route reads
   * `null` as no request. Not a registry field — the PATCH route handles it.
   */
  bindingOwner: z.enum(BINDING_OWNERS).nullable().optional(),

  name: z
    .string()
    .trim()
    .min(1, 'Name cannot be empty')
    .max(100, 'Name must be less than 100 characters')
    .optional(),

  slug: slugSchema.pipe(z.string().max(100, 'Slug must be less than 100 characters')).optional(),

  description: z
    .string()
    .trim()
    .min(1, 'Description cannot be empty')
    .max(5000, 'Description must be less than 5000 characters')
    .optional(),

  systemInstructions: z
    .string()
    .min(1, 'System instructions cannot be empty')
    .max(50000, 'System instructions must be less than 50000 characters')
    .optional(),

  model: z
    .string()
    .min(1, 'Model cannot be empty')
    .max(100, 'Model must be less than 100 characters')
    .optional(),

  provider: z
    .string()
    .min(1, 'Provider cannot be empty')
    .max(50, 'Provider must be less than 50 characters')
    .optional(),

  fallbackProviders: z
    .array(z.string().max(50, 'Provider slug must be less than 50 characters'))
    .max(5, 'At most 5 fallback providers')
    .optional(),

  providerConfig: z.record(z.string(), z.unknown()).optional(),

  temperature: z
    .number()
    .min(0, 'Temperature must be at least 0')
    .max(2, 'Temperature must be at most 2')
    .optional(),

  maxTokens: z
    .number()
    .int('Max tokens must be an integer')
    .min(1, 'Max tokens must be at least 1')
    .max(200000, 'Max tokens must be at most 200000')
    .optional(),

  reasoningEffort: z.enum(REASONING_EFFORTS).nullable().optional(),

  ...modelParamFields,
  ...agentProviderToolsField,

  monthlyBudgetUsd: z
    .number()
    .positive('Monthly budget must be positive')
    .max(10000, 'Monthly budget must be at most $10,000')
    .nullable()
    .optional(),

  // See createAgentSchema for the per-turn cap framing — runaway-loop
  // guard from improvement #39. Nullable on update so admins can clear
  // the override and fall back to the org default.
  maxCostPerTurnUsd: z
    .number()
    .min(0.01, 'Per-turn cap must be at least $0.01')
    .max(10000, 'Per-turn cap must be at most $10,000')
    .nullable()
    .optional(),

  metadata: metadataSchema,

  rateLimitRpm: z
    .number()
    .int('Rate limit must be an integer')
    .min(1, 'Rate limit must be at least 1 RPM')
    .max(10000, 'Rate limit must be at most 10,000 RPM')
    .nullable()
    .optional(),

  inputGuardMode: z.enum(['log_only', 'warn_and_continue', 'block']).nullable().optional(),
  outputGuardMode: z.enum(['log_only', 'warn_and_continue', 'block']).nullable().optional(),
  citationGuardMode: z.enum(['log_only', 'warn_and_continue', 'block']).nullable().optional(),
  privacyMode: z.enum(PRIVACY_TIGHTENING_MODES).nullable().optional(),
  privacyConfidentialPersonal: z.enum(CONFIDENTIAL_TIGHTENING_POLICIES).nullable().optional(),
  privacyConfidentialCommercial: z.enum(CONFIDENTIAL_TIGHTENING_POLICIES).nullable().optional(),
  maxHistoryTokens: z
    .number()
    .int('Max history tokens must be an integer')
    .min(1000, 'Max history tokens must be at least 1000')
    .max(2000000, 'Max history tokens must be at most 2,000,000')
    .nullable()
    .optional(),
  maxHistoryMessages: z
    .number()
    .int('Memory length must be an integer')
    .min(0, 'Memory length must be at least 0')
    .max(500, 'Memory length must be at most 500')
    .nullable()
    .optional(),
  retentionDays: z
    .number()
    .int('Retention days must be an integer')
    .min(1, 'Retention days must be at least 1')
    .max(3650, 'Retention days must be at most 3650')
    .nullable()
    .optional(),

  visibility: agentVisibilitySchema.optional(),

  knowledgeAccessMode: z.enum(['full', 'restricted']).optional(),

  /**
   * IDs of `KnowledgeTag` rows this agent may search (only consulted when
   * knowledgeAccessMode === 'restricted'). When omitted from the patch body the
   * route leaves the join rows untouched; pass `[]` to clear all tag grants.
   */
  grantedTagIds: z.array(cuidSchema).max(200, 'At most 200 tag grants per agent').optional(),

  /**
   * IDs of `AiKnowledgeDocument` rows this agent may search directly (only
   * consulted when knowledgeAccessMode === 'restricted'). Omit to leave grants
   * untouched; pass `[]` to clear them. System-scoped docs always pass through
   * the resolver — granting them explicitly is unnecessary.
   */
  grantedDocumentIds: z
    .array(cuidSchema)
    .max(1000, 'At most 1000 document grants per agent')
    .optional(),

  topicBoundaries: z.array(z.string().max(200)).max(50, 'At most 50 topic boundaries').optional(),

  knowledgeRetrievalMode: z.enum(['model', 'first_turn', 'every_turn', 'keywords']).optional(),
  knowledgeTriggerKeywords: z
    .array(z.string().min(1).max(100))
    .max(50, 'At most 50 trigger keywords')
    .optional(),

  brandVoiceInstructions: z
    .string()
    .max(10000, 'Brand voice instructions must be less than 10000 characters')
    .nullable()
    .optional(),

  // Agent-profile inheritance — see lib/orchestration/agents/resolve-effective-prompt.ts.
  profileId: cuidSchema.nullable().optional(),
  persona: z
    .string()
    .max(50000, 'Persona must be less than 50,000 characters')
    .nullable()
    .optional(),
  guardrails: z
    .string()
    .max(10000, 'Guardrails must be less than 10,000 characters')
    .nullable()
    .optional(),
  personaMode: z.enum(['override', 'append']).optional(),
  voiceMode: z.enum(['override', 'append']).optional(),
  guardrailsMode: z.enum(['override', 'append']).optional(),

  enableVoiceInput: z.boolean().optional(),

  enableImageInput: z.boolean().optional(),

  enableDocumentInput: z.boolean().optional(),

  sendUncheckedAttachments: z.boolean().optional(),

  runtimePromptManaged: z.boolean().optional(),
  runtimePromptNote: z
    .string()
    .max(2000, 'Runtime prompt note must be less than 2,000 characters')
    .nullable()
    .optional(),

  isActive: z.boolean().optional(),
});

/**
 * Update agent schema (PATCH /api/v1/admin/orchestration/agents/[id]) — the
 * field shape plus the keyword-mode cross-field check.
 */
export const updateAgentSchema = updateAgentObjectSchema.superRefine((data, ctx) => {
  // See createAgentSchema — same UX trap. We only enforce when both fields
  // are present in the same payload (the form always sends them as a pair).
  // A bare `mode: 'keywords'` patch without keywords passes; the caller is
  // expected to verify the resulting combined row is consistent.
  if (
    data.knowledgeRetrievalMode === 'keywords' &&
    data.knowledgeTriggerKeywords !== undefined &&
    data.knowledgeTriggerKeywords.length === 0
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['knowledgeTriggerKeywords'],
      message: 'Add at least one trigger keyword when retrieval mode is "keywords".',
    });
  }
});

/**
 * List agents query schema — GET /api/v1/admin/orchestration/agents
 * Pagination + filters. `q` searches name/slug/description.
 */
export const listAgentsQuerySchema = paginationQuerySchema.extend({
  isActive: queryBooleanSchema.optional(),
  provider: z.string().trim().max(50).optional(),
  isSystem: queryBooleanSchema.optional(),
  q: z.string().trim().max(200).optional(),
  /**
   * Discriminator filter. `chat` (default) for end-user-facing agents,
   * `judge` for evaluation judge agents. The agents list page passes
   * `kind=chat` so judges don't appear there; the run-create metric
   * picker passes `kind=judge` to populate the judge dropdown.
   */
  kind: z.enum(['chat', 'judge']).optional(),
  /**
   * Filter by agent profile. `'none'` returns only agents with no profile
   * assigned (`profileId IS NULL`); a CUID returns only agents linked to
   * that profile. Absence = no filter (all agents regardless of profile).
   */
  profileId: z.union([cuidSchema, z.literal('none')]).optional(),
});

/**
 * A single entry in `AiAgent.systemInstructionsHistory`. Pushed on every PATCH
 * that actually changes `systemInstructions`, and on every successful revert.
 */
export const systemInstructionsHistoryEntrySchema = z.object({
  instructions: z.string().min(1),
  changedAt: z.string().datetime(),
  changedBy: z.string().min(1),
});

/**
 * Runtime validator for the full `systemInstructionsHistory` JSON column.
 * Use `safeParse` at read time (same warn-and-skip pattern we use for
 * `capabilityFunctionDefinitionSchema`) so a malformed row can't crash
 * the admin routes.
 */
export const systemInstructionsHistorySchema = z.array(systemInstructionsHistoryEntrySchema);

/**
 * Revert request — `versionIndex` is an index into the history array
 * (oldest = 0, newest = length - 1). The route pushes the *current*
 * instructions onto history before overwriting them, so the forward
 * value is never lost.
 */
export const instructionsRevertSchema = z.object({
  versionIndex: z.number().int().min(0),
});

/**
 * Clone agent body (POST /api/v1/admin/orchestration/agents/:id/clone)
 *
 * Both fields are optional — defaults to "{source.name} (Copy)" and
 * "{source.slug}-copy".
 */
export const cloneAgentBodySchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  slug: slugSchema.pipe(z.string().max(100)).optional(),
});

// ============================================================================
// Capability Schemas
// ============================================================================

/** Execution type enum */
const executionTypeSchema = z.enum(['internal', 'api', 'webhook']);

/**
 * Capability slugs permit underscores as well as hyphens, unlike every other
 * slug in the system.
 *
 * A capability slug is not only an identifier — it is the tool name advertised
 * to the LLM (`getCapabilityDefinitions` sets `name` from it) and the key
 * dispatch resolves. Every built-in uses the underscore convention LLM tool
 * names conventionally take (`search_knowledge_base`, `estimate_workflow_cost`,
 * …), but those rows are seeded straight through Prisma and never met the
 * shared `slugSchema`, which is hyphen-only. Requiring
 * `functionDefinition.name === slug` (#509) makes that gap bite: without this,
 * a capability authored through the API could not carry an underscore tool name
 * at all, so it could never match the convention its thirteen shipped siblings
 * use.
 *
 * **Wider in charset, NARROWER in length** — not "strictly wider", as this
 * said until a review caught it sitting directly above the `.max(64)` that
 * contradicts it. Both separators are legal in OpenAI and Anthropic tool names
 * (`^[a-zA-Z0-9_-]{1,64}$`), but a slug of 65–100 characters was creatable
 * before and is now refused on create *and* update — so a read-modify-write
 * PATCH echoing a legacy slug 400s on a field it did not change. The admin
 * form drops `slug` from its edit payload for exactly that reason.
 */
export const capabilitySlugSchema = z
  .string()
  .regex(
    /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/,
    'Slug must be lowercase alphanumeric, separated by hyphens or underscores'
  )
  // 64, not the usual 100: the slug is the advertised tool name, and a longer
  // one is rejected by the provider charset. Capping at the write boundary
  // beats accepting it and having `getCapabilityDefinitions` drop the
  // capability from every toolset with only a warn log to show for it.
  .pipe(z.string().max(64, 'Slug must be at most 64 characters'));

/**
 * Create capability schema (POST /api/v1/admin/orchestration/capabilities)
 */
export const createCapabilitySchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'Name is required')
      .max(100, 'Name must be less than 100 characters'),

    slug: capabilitySlugSchema,

    description: z
      .string()
      .trim()
      .min(1, 'Description is required')
      .max(5000, 'Description must be less than 5000 characters'),

    category: z
      .string()
      .trim()
      .min(1, 'Category is required')
      .max(50, 'Category must be less than 50 characters'),

    // `description` and `parameters` are REQUIRED, matching the read validator
    // (`capabilityFunctionDefinitionSchema`). A write replaces the whole JSON
    // column, so accepting `{ name }` alone silently discarded the rest and
    // left a row the runtime cannot parse — inert everywhere, and (on PATCH) a
    // way to walk around the slug-agreement check in two steps (#509).
    functionDefinition: z
      .object({
        name: z.string().min(1),
        description: z.string(),
        parameters: z.record(z.string(), z.unknown()),
      })
      .passthrough(),

    executionType: executionTypeSchema,

    executionHandler: z
      .string()
      .min(1, 'Execution handler is required')
      .max(500, 'Execution handler must be less than 500 characters'),

    executionConfig: z.record(z.string(), z.unknown()).optional(),

    requiresApproval: z.boolean().default(false),

    approvalTimeoutMs: approvalTimeoutMsSchema.nullable().optional(),

    rateLimit: z
      .number()
      .int('Rate limit must be an integer')
      .min(1, 'Rate limit must be at least 1')
      .max(10000, 'Rate limit must be at most 10000')
      .nullable()
      .optional(),

    isActive: z.boolean().default(true),

    metadata: metadataSchema,
  })
  .superRefine((data, ctx) => {
    // The tool name advertised to a model and the slug that selects the
    // handler must be the same string, because dispatch resolves the emitted
    // name AS the slug. Divergence meant a capability was checked by the #476
    // tool-call guard under one identity and executed under another (#509).
    // The runtime backstop is in `getCapabilityDefinitions`, which advertises
    // the slug regardless; this stops the divergence being authored at all.
    if (data.functionDefinition.name !== data.slug) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'functionDefinition.name must equal slug',
        path: ['functionDefinition', 'name'],
      });
    }

    if (
      (data.executionType === 'api' || data.executionType === 'webhook') &&
      data.executionHandler
    ) {
      try {
        new URL(data.executionHandler);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Execution handler must be a valid URL for api and webhook types',
          path: ['executionHandler'],
        });
      }
    }
  });

/**
 * Update capability schema (PATCH /api/v1/admin/orchestration/capabilities/[id])
 */
export const updateCapabilitySchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'Name cannot be empty')
      .max(100, 'Name must be less than 100 characters')
      .optional(),

    slug: capabilitySlugSchema.optional(),

    description: z
      .string()
      .trim()
      .min(1, 'Description cannot be empty')
      .max(5000, 'Description must be less than 5000 characters')
      .optional(),

    category: z
      .string()
      .trim()
      .min(1, 'Category cannot be empty')
      .max(50, 'Category must be less than 50 characters')
      .optional(),

    // Required within the object for the same reason as create: the column is
    // replaced wholesale, so a partial write destroys the rest of the
    // definition. The object itself stays optional — a PATCH need not touch it.
    functionDefinition: z
      .object({
        name: z.string().min(1),
        description: z.string(),
        parameters: z.record(z.string(), z.unknown()),
      })
      .passthrough()
      .optional(),

    executionType: executionTypeSchema.optional(),

    executionHandler: z
      .string()
      .min(1, 'Execution handler cannot be empty')
      .max(500, 'Execution handler must be less than 500 characters')
      .optional(),

    executionConfig: z.record(z.string(), z.unknown()).optional(),

    requiresApproval: z.boolean().optional(),

    approvalTimeoutMs: approvalTimeoutMsSchema.nullable().optional(),

    rateLimit: z
      .number()
      .int('Rate limit must be an integer')
      .min(1, 'Rate limit must be at least 1')
      .max(10000, 'Rate limit must be at most 10000')
      .nullable()
      .optional(),

    isActive: z.boolean().optional(),

    metadata: metadataSchema,
  })
  .superRefine((data, ctx) => {
    if (
      (data.executionType === 'api' || data.executionType === 'webhook') &&
      data.executionHandler
    ) {
      try {
        new URL(data.executionHandler);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Execution handler must be a valid URL for api and webhook types',
          path: ['executionHandler'],
        });
      }
    }

    // A PATCH can move either half of the pair independently, so only the
    // both-present case is decidable from the body alone. The partial cases
    // need the stored row and are checked in the PATCH handler. See
    // `createCapabilitySchema` for why they must agree (#509).
    if (data.slug && data.functionDefinition && data.functionDefinition.name !== data.slug) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'functionDefinition.name must equal slug',
        path: ['functionDefinition', 'name'],
      });
    }
  });

/**
 * List capabilities query schema — GET /api/v1/admin/orchestration/capabilities
 */
export const listCapabilitiesQuerySchema = paginationQuerySchema.extend({
  isActive: queryBooleanSchema.optional(),
  category: z.string().trim().max(50).optional(),
  executionType: executionTypeSchema.optional(),
  q: z.string().trim().max(200).optional(),
});

// ============================================================================
// Capability Quarantine Schemas
// ============================================================================
//
// Quarantine is incident-response: an admin disables a capability across all
// agents because a vendor API is misbehaving or sending wrong data. Distinct
// from `isActive` (routine on/off) — see `AiCapability.quarantineState` in
// `prisma/schema.prisma`.
//
// Routes: POST .../capabilities/[id]/quarantine and .../[id]/unquarantine.

export const quarantineStateSchema = z.enum(['active', 'quarantined-soft', 'quarantined-hard']);

export type QuarantineState = z.infer<typeof quarantineStateSchema>;

/**
 * Body for POST `/api/v1/admin/orchestration/capabilities/[id]/quarantine`.
 *
 * `mode` distinguishes soft (agent sees structured error, can route around it
 * via plan/orchestrator) from hard (dispatcher refuses dispatch entirely;
 * skipFollowup so the model's tool loop stops). `reason` is required and
 * surfaces in audit logs, hook payloads, the per-agent banner, and the
 * dispatcher error message. `expiresAt` auto-clears at read time when null
 * or absent the quarantine is indefinite.
 */
export const quarantineCapabilitySchema = z.object({
  mode: z.enum(['quarantined-soft', 'quarantined-hard']),
  reason: z.string().trim().min(1, 'Reason is required').max(500),
  expiresAt: z.string().datetime().nullable().optional(),
});

export type QuarantineCapabilityInput = z.infer<typeof quarantineCapabilitySchema>;

// ============================================================================
// Knowledge Tag Schemas (knowledge-access-control)
// ============================================================================

/**
 * Slug for a KnowledgeTag — lowercase alphanumeric + hyphens, used as the stable
 * cross-environment identifier in backups and as the API path key.
 */
const knowledgeTagSlugSchema = z
  .string()
  .trim()
  .min(1, 'Slug is required')
  .max(64, 'Slug must be 64 chars or less')
  .regex(/^[a-z0-9-]+$/, 'Slug must be lowercase alphanumeric with hyphens only');

const knowledgeTagNameSchema = z
  .string()
  .trim()
  .min(1, 'Name is required')
  .max(120, 'Name must be 120 chars or less');

const knowledgeTagDescriptionSchema = z
  .string()
  .trim()
  .max(500, 'Description must be 500 chars or less')
  .optional();

export const createKnowledgeTagSchema = z.object({
  slug: knowledgeTagSlugSchema,
  name: knowledgeTagNameSchema,
  description: knowledgeTagDescriptionSchema,
});

export const updateKnowledgeTagSchema = z
  .object({
    slug: knowledgeTagSlugSchema.optional(),
    name: knowledgeTagNameSchema.optional(),
    description: knowledgeTagDescriptionSchema,
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided',
  });

export const listKnowledgeTagsQuerySchema = paginationQuerySchema.extend({
  q: z.string().trim().max(200).optional(),
});

/**
 * Update knowledge document — admin mutation. Mutable surfaces: the display
 * `name` and the tag list. Pass `tagIds: []` to clear all tags; omit a field
 * to leave it untouched.
 */
export const updateKnowledgeDocumentSchema = z
  .object({
    name: z.string().trim().min(1, 'Name is required').max(255, 'Name is too long').optional(),
    tagIds: z.array(cuidSchema).max(50, 'At most 50 tags per document').optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided',
  });

// ============================================================================
// Agent → Capability Pivot Schemas
// ============================================================================

/**
 * Attach a capability to an agent — POST /agents/[id]/capabilities
 * The `capabilityId` identifies the `AiCapability` row to link. The pivot
 * row (`AiAgentCapability`) is keyed by the compound `(agentId, capabilityId)`.
 */
export const attachAgentCapabilitySchema = z.object({
  capabilityId: cuidSchema,
  isEnabled: z.boolean().default(true),
  customConfig: z.record(z.string(), z.unknown()).nullable().optional(),
  customRateLimit: z
    .number()
    .int('Custom rate limit must be an integer')
    .min(1, 'Custom rate limit must be at least 1')
    .max(10000, 'Custom rate limit must be at most 10000')
    .nullable()
    .optional(),
});

/**
 * Update an agent↔capability link — PATCH /agents/[id]/capabilities/[capId]
 * All fields optional. The pivot is identified by the URL params, not the body.
 */
export const updateAgentCapabilitySchema = z
  .object({
    isEnabled: z.boolean().optional(),
    customConfig: z.record(z.string(), z.unknown()).nullable().optional(),
    customRateLimit: z
      .number()
      .int('Custom rate limit must be an integer')
      .min(1, 'Custom rate limit must be at least 1')
      .max(10000, 'Custom rate limit must be at most 10000')
      .nullable()
      .optional(),
  })
  .refine(
    (v) =>
      v.isEnabled !== undefined || v.customConfig !== undefined || v.customRateLimit !== undefined,
    { message: 'At least one field must be provided' }
  );

// ============================================================================
// Agent Export / Import Schemas
// ============================================================================

/**
 * Export request — POST /agents/export
 * Bulk-exports the selected agents into a versioned bundle suitable for
 * version control or migrating between environments.
 */
export const exportAgentsSchema = z.object({
  agentIds: z.array(cuidSchema).min(1, 'At least one agentId required').max(100),
});

/** Bulk operations on multiple agents at once. */
export const bulkAgentActionSchema = z.object({
  action: z.enum(['activate', 'deactivate', 'delete']),
  agentIds: z.array(cuidSchema).min(1, 'At least one agentId required').max(100),
});

/**
 * Bulk provider connection-test — body for POST /providers/test-bulk.
 * Capped at 50 to match the per-request rate-limit budget; in practice
 * orchestrators rarely have more than ~10 providers configured.
 */
export const bulkProviderTestSchema = z.object({
  providerIds: z.array(cuidSchema).min(1, 'At least one providerId required').max(50),
});

// ============================================================================
// Embed Token Schemas
// ============================================================================

/** Create embed token — POST /agents/:id/embed-tokens */
export const createEmbedTokenSchema = z.object({
  label: z.string().min(1, 'Label must not be empty').max(100).optional(),
  allowedOrigins: z.array(z.string().url().max(500)).max(20).default([]),
});

/** Update embed token — PATCH /agents/:id/embed-tokens/:tokenId */
export const updateEmbedTokenSchema = z
  .object({
    label: z.string().max(100).nullable().optional(),
    allowedOrigins: z.array(z.string().url().max(500)).max(20).optional(),
    isActive: z.boolean().optional(),
  })
  .refine(
    (v) => v.label !== undefined || v.allowedOrigins !== undefined || v.isActive !== undefined,
    { message: 'At least one field must be provided' }
  );

// ============================================================================
// Widget Config Schemas (per-agent embed-widget appearance + copy)
// ============================================================================

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
// Restrictive font-family allowlist: word chars, spaces, commas, single + double
// quotes, hyphens. Blocks `}` `{` `;` parentheses so a stored value cannot
// escape the CSS declaration when injected as a custom property.
const FONT_FAMILY = /^[\w\s,'"-]+$/;

const DEFAULT_FONT_FAMILY = `-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;

/** Resolved widget configuration with all defaults filled in. */
export const widgetConfigSchema = z.object({
  primaryColor: z.string().regex(HEX_COLOR, 'Must be a 6-digit hex like #2563eb'),
  surfaceColor: z.string().regex(HEX_COLOR, 'Must be a 6-digit hex like #ffffff'),
  textColor: z.string().regex(HEX_COLOR, 'Must be a 6-digit hex like #111827'),
  fontFamily: z.string().min(1).max(200).regex(FONT_FAMILY, 'Disallowed character in font stack'),
  headerTitle: z.string().min(1).max(60),
  headerSubtitle: z.string().max(100),
  inputPlaceholder: z.string().min(1).max(80),
  sendLabel: z.string().min(1).max(30),
  conversationStarters: z.array(z.string().min(1).max(200)).max(4),
  footerText: z.string().max(80),
});

export type WidgetConfig = z.infer<typeof widgetConfigSchema>;

export const DEFAULT_WIDGET_CONFIG: WidgetConfig = {
  primaryColor: '#2563eb',
  surfaceColor: '#ffffff',
  textColor: '#111827',
  fontFamily: DEFAULT_FONT_FAMILY,
  headerTitle: 'Chat',
  headerSubtitle: '',
  inputPlaceholder: 'Type a message…',
  sendLabel: 'Send',
  conversationStarters: [],
  footerText: '',
};

/** Partial PATCH body for the admin endpoint. At least one field required. */
export const updateWidgetConfigSchema = widgetConfigSchema
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field must be provided' });

/**
 * Merge a stored partial widgetConfig (or null) with defaults to produce a
 * fully-resolved WidgetConfig. Unknown stored fields are ignored. Invalid
 * stored fields fall back to their default.
 */
export function resolveWidgetConfig(stored: unknown): WidgetConfig {
  if (!stored || typeof stored !== 'object') return DEFAULT_WIDGET_CONFIG;
  const merged = { ...DEFAULT_WIDGET_CONFIG, ...(stored as Record<string, unknown>) };
  const parsed = widgetConfigSchema.safeParse(merged);
  return parsed.success ? parsed.data : DEFAULT_WIDGET_CONFIG;
}

// ============================================================================
// Webhook Schemas
// ============================================================================

/**
 * Platform webhook event types.
 *
 * **Deliberately closed — a fork does NOT extend this list** (decided with #465,
 * which opened `HOOK_EVENT_TYPES`). Two reasons:
 *
 *  1. The event-hook registry already covers the case. A hook's only action type
 *     *is* a webhook (`HookAction = WebhookAction`), so a fork emits
 *     `emitHookEvent('app.invoice.paid', data)` and registers an `AiEventHook`
 *     with a webhook action — fork-owned event, HTTP POST, no platform edit.
 *     Widening this list too would be a second path to the same outcome.
 *  2. These values are rendered directly into `<select>` options
 *     (`webhook-form.tsx`, `webhook-dlq-table.tsx`) and cross-referenced against
 *     `WIRED_WEBHOOK_EVENT_TYPES` to grey out events that never fire. A
 *     fork-namespaced value has no label, no wired-ness answer, and no emit-site
 *     row in the docs — so it would render as an unexplained option.
 *
 * If you are reaching for this to emit your own event, use the hook registry
 * (`lib/orchestration/hooks/types.ts`, `app.*` / `framework.*`) instead.
 */
export const WEBHOOK_EVENT_TYPES = [
  'budget_exceeded',
  'workflow_failed',
  'approval_required',
  'circuit_breaker_opened',
  'conversation_started',
  'conversation_completed',
  'message_created',
  'agent_updated',
  'budget_threshold_reached',
  'execution_completed',
  'execution_failed',
  'execution_crashed',
] as const;

export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

/**
 * Subset of `WEBHOOK_EVENT_TYPES` that actually has a `dispatchWebhookEvent`
 * call site in the codebase. The form greys out everything else so admins
 * don't subscribe to events that will never fire.
 *
 * Keep this in sync with the emit-site table in
 * `.context/orchestration/hooks.md`. When you wire a previously unwired
 * event, move it into this list.
 */
export const WIRED_WEBHOOK_EVENT_TYPES = [
  'budget_exceeded',
  'workflow_failed',
  'approval_required',
  'circuit_breaker_opened',
  'agent_updated',
  'execution_crashed',
] as const satisfies readonly WebhookEventType[];

export function isWiredWebhookEvent(event: string): event is WebhookEventType {
  return (WIRED_WEBHOOK_EVENT_TYPES as readonly string[]).includes(event);
}

/**
 * Retry policy bounds — picked to keep behaviour predictable for partners.
 * 10 attempts × 24h ceiling per backoff entry is enough headroom for any
 * realistic notification stream while preventing a misconfigured row from
 * holding deliveries indefinitely.
 */
export const WEBHOOK_MAX_ATTEMPTS_MIN = 1;
export const WEBHOOK_MAX_ATTEMPTS_MAX = 10;
export const WEBHOOK_BACKOFF_MIN_MS = 1_000; // 1s
export const WEBHOOK_BACKOFF_MAX_MS = 24 * 60 * 60 * 1_000; // 24h

const retryPolicyFields = {
  maxAttempts: z.number().int().min(WEBHOOK_MAX_ATTEMPTS_MIN).max(WEBHOOK_MAX_ATTEMPTS_MAX),
  retryBackoffMs: z
    .array(z.number().int().min(WEBHOOK_BACKOFF_MIN_MS).max(WEBHOOK_BACKOFF_MAX_MS))
    .max(WEBHOOK_MAX_ATTEMPTS_MAX - 1),
};

/**
 * Ensure the backoff array has enough entries for the configured attempts.
 * With N attempts you need N-1 delays between them.
 */
function refineBackoffLength<T extends { maxAttempts?: number; retryBackoffMs?: number[] }>(
  schema: z.ZodType<T>
): z.ZodType<T> {
  return schema.refine(
    (data) => {
      if (data.maxAttempts === undefined || data.retryBackoffMs === undefined) return true;
      return data.retryBackoffMs.length >= data.maxAttempts - 1;
    },
    {
      message: 'retryBackoffMs must contain at least (maxAttempts - 1) entries',
      path: ['retryBackoffMs'],
    }
  );
}

/**
 * Subscription delivery channels. `webhook` POSTs an HMAC-signed JSON
 * payload; `email` sends a rendered React Email via Resend. Both feed
 * off the same `events` array and the same per-row retry policy so an
 * admin's mental model is identical across channels.
 */
export const SUBSCRIPTION_CHANNELS = ['webhook', 'email'] as const;
export type SubscriptionChannel = (typeof SUBSCRIPTION_CHANNELS)[number];

const eventsField = z
  .array(z.enum(WEBHOOK_EVENT_TYPES))
  .min(1, 'At least one event type is required')
  .max(WEBHOOK_EVENT_TYPES.length);

// Optional entity-scoping filters. Empty array = no constraint on that
// dimension. CUID check matches the rest of this file; 50-entry cap
// bounds payload size and keeps the in-memory dispatcher filter cheap.
// Semantics: dimension-specific — see lib/orchestration/webhooks/event-entity-keys.ts.
const entityScopeFields = {
  agentIds: z.array(z.string().cuid()).max(50).optional(),
  workflowIds: z.array(z.string().cuid()).max(50).optional(),
};

const commonFields = {
  events: eventsField,
  description: z.string().max(500).optional(),
  isActive: z.boolean().optional(),
  maxAttempts: retryPolicyFields.maxAttempts.optional(),
  retryBackoffMs: retryPolicyFields.retryBackoffMs.optional(),
  ...entityScopeFields,
};

const webhookChannelFields = {
  channel: z.literal('webhook'),
  url: z
    .string()
    .url('Must be a valid URL')
    .max(2000)
    .refine((url) => isSafeProviderUrl(url), 'URL is not allowed (private or internal address)'),
  secret: z.string().min(16, 'Secret must be at least 16 characters').max(256),
};

const emailChannelFields = {
  channel: z.literal('email'),
  emailAddress: z.string().email('Must be a valid email address').max(320),
};

/**
 * Create-subscription body. Channel-discriminated so callers get a
 * precise error when they mix channels (e.g. an email row with a URL).
 *
 * Defaults `channel` to `webhook` so existing API consumers that don't
 * know about the new field keep working unchanged.
 *
 * Uses `z.union` rather than `z.discriminatedUnion` because the refined
 * branches (backoff-length validation) don't satisfy the discriminated
 * union's literal-property constraint — the inner refine wraps the
 * object type. Practical impact: error messages on a mismatched
 * `channel` value list both branches' failures rather than just the one
 * that matched, which is fine here since there are only two.
 */
export const createWebhookSchema = z.preprocess(
  (raw) => {
    if (raw && typeof raw === 'object' && !('channel' in (raw as Record<string, unknown>))) {
      return { ...(raw as Record<string, unknown>), channel: 'webhook' };
    }
    return raw;
  },
  z.union([
    refineBackoffLength(z.object({ ...commonFields, ...webhookChannelFields })),
    refineBackoffLength(z.object({ ...commonFields, ...emailChannelFields })),
  ])
);

/**
 * Patch-subscription body. Channel is optional on update — when omitted
 * we keep whatever's already stored. When provided, the corresponding
 * destination field becomes required (you can't flip a row from webhook
 * to email without supplying an emailAddress, and vice versa).
 */
const updateCommonFields = {
  events: eventsField.optional(),
  description: z.string().max(500).nullable().optional(),
  isActive: z.boolean().optional(),
  maxAttempts: retryPolicyFields.maxAttempts.optional(),
  retryBackoffMs: retryPolicyFields.retryBackoffMs.optional(),
  ...entityScopeFields,
};

const updateWebhookChannelFields = {
  channel: z.literal('webhook').optional(),
  url: z
    .string()
    .url('Must be a valid URL')
    .max(2000)
    .refine((url) => isSafeProviderUrl(url), 'URL is not allowed (private or internal address)')
    .optional(),
  secret: z.string().min(16).max(256).optional(),
};

const updateEmailChannelFields = {
  channel: z.literal('email'),
  emailAddress: z.string().email('Must be a valid email address').max(320).optional(),
};

export const updateWebhookSchema = z.union([
  // No channel supplied → patch keeps the existing channel. Allow any of
  // the channel-specific fields to come along (the API merges them onto
  // the stored row and the dispatcher only reads the ones matching the
  // current channel).
  refineBackoffLength(
    z.object({
      ...updateCommonFields,
      ...updateWebhookChannelFields,
      emailAddress: z.string().email('Must be a valid email address').max(320).optional(),
    })
  ),
  // Explicit email channel — emailAddress is the only required field and
  // even that is optional on update (omitted means "keep current address").
  refineBackoffLength(z.object({ ...updateCommonFields, ...updateEmailChannelFields })),
]);

export const listWebhooksQuerySchema = paginationQuerySchema.extend({
  isActive: queryBooleanSchema.optional(),
});

/**
 * One agent inside an export bundle. Strips server-owned fields
 * (`id`, `createdAt`, `updatedAt`, `createdBy`) and embeds attached
 * capabilities by slug so the bundle is portable across environments.
 */
export const bundledAgentSchema = z.object({
  name: z.string().min(1).max(100),
  slug: z.string().min(1).max(100),
  isSystem: z.boolean().default(false),
  description: z.string().min(1).max(5000),
  systemInstructions: z.string().min(1).max(50000),
  systemInstructionsHistory: systemInstructionsHistorySchema.default([]),
  model: z.string().min(1).max(100),
  provider: z.string().min(1).max(50),
  providerConfig: z.record(z.string(), z.unknown()).nullable().optional(),
  temperature: z.number().min(0).max(2),
  maxTokens: z.number().int().min(1).max(200000),
  // Reasoning-effort bucket. Optional — older bundles omit it, in which
  // case the agent is imported with null and the runtime sends no
  // reasoning_effort.
  reasoningEffort: z.enum(REASONING_EFFORTS).nullable().optional(),
  // Optional — bundles written before these existed import with none set.
  ...modelParamFields,
  ...agentProviderToolsField,
  monthlyBudgetUsd: z.number().positive().max(10000).nullable().optional(),
  // Per-turn cost cap (USD) — runaway-loop guard from improvement #39.
  // Optional so older backup bundles round-trip; null preserves "no cap".
  maxCostPerTurnUsd: z.number().min(0.01).max(10000).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  isActive: z.boolean(),
  fallbackProviders: z.array(z.string().max(50)).max(5).default([]),
  rateLimitRpm: z.number().int().min(1).max(10000).nullable().optional(),
  inputGuardMode: z.enum(['log_only', 'warn_and_continue', 'block']).nullable().optional(),
  outputGuardMode: z.enum(['log_only', 'warn_and_continue', 'block']).nullable().optional(),
  citationGuardMode: z.enum(['log_only', 'warn_and_continue', 'block']).nullable().optional(),
  privacyMode: z.enum(PRIVACY_TIGHTENING_MODES).nullable().optional(),
  privacyConfidentialPersonal: z.enum(CONFIDENTIAL_TIGHTENING_POLICIES).nullable().optional(),
  privacyConfidentialCommercial: z.enum(CONFIDENTIAL_TIGHTENING_POLICIES).nullable().optional(),
  maxHistoryTokens: z.number().int().min(1000).max(2000000).nullable().optional(),
  maxHistoryMessages: z.number().int().min(0).max(500).nullable().optional(),
  retentionDays: z.number().int().min(1).max(3650).nullable().optional(),
  visibility: agentVisibilitySchema.default('internal'),
  // `knowledgeCategories` was the legacy free-text scoping field on AiAgent.
  // Dropped in Phase 6; backup bundles produced from older code still carry
  // it, so we accept (and ignore) the field for backwards-compat reading.
  knowledgeCategories: z.array(z.string()).optional(),
  topicBoundaries: z.array(z.string().max(200)).max(50).default([]),
  brandVoiceInstructions: z.string().max(10000).nullable().optional(),
  // widgetConfig is opaque on the wire (z.unknown) — the receiving side
  // re-validates it through resolveWidgetConfig before reading. Older
  // bundles that pre-date item 7 omit it; null = use defaults.
  widgetConfig: z.unknown().nullable().optional(),
  // Fields below were added to AiAgent after the bundle was first authored.
  // All optional/defaulted so older bundles still import unchanged; mirror the
  // constraints in createAgentSchema. See #332.
  kind: z.enum(['chat', 'judge']).default('chat'),
  knowledgeAccessMode: z.enum(['full', 'restricted']).default('full'),
  knowledgeRetrievalMode: z
    .enum(['model', 'first_turn', 'every_turn', 'keywords'])
    .default('model'),
  knowledgeTriggerKeywords: z.array(z.string().min(1).max(100)).max(50).default([]),
  persona: z.string().max(50000).nullable().optional(),
  guardrails: z.string().max(10000).nullable().optional(),
  personaMode: z.enum(['override', 'append']).default('override'),
  voiceMode: z.enum(['override', 'append']).default('override'),
  guardrailsMode: z.enum(['override', 'append']).default('override'),
  enableVoiceInput: z.boolean().default(false),
  enableImageInput: z.boolean().default(false),
  enableDocumentInput: z.boolean().default(false),
  sendUncheckedAttachments: z.boolean().default(false),
  runtimePromptManaged: z.boolean().default(false),
  runtimePromptNote: z.string().max(2000).nullable().optional(),
  // Cross-environment relations carried by stable reference (slug), re-linked
  // on import. A referenced profile/tag/document missing in the target env FAILS
  // the import with an actionable message (unlike capabilities, which
  // warn-and-skip) — a dropped profile or knowledge scope silently changes agent
  // behaviour. Document grants use `AiKnowledgeDocument.slug`, the stable
  // cross-environment key added in #338.
  profileSlug: z.string().min(1).max(100).nullable().optional(),
  knowledgeTagSlugs: z.array(z.string().min(1).max(100)).max(200).default([]),
  knowledgeDocumentSlugs: z.array(z.string().min(1).max(150)).max(500).default([]),
  capabilities: z
    .array(
      z.object({
        slug: z.string().min(1).max(100),
        isEnabled: z.boolean().default(true),
        customConfig: z.record(z.string(), z.unknown()).nullable().optional(),
        customRateLimit: z.number().int().min(1).max(10000).nullable().optional(),
      })
    )
    .default([]),
});

/**
 * Full export bundle shape. Both the export route (produces) and the
 * import route (consumes) reference this schema, so round-tripping is
 * type-safe.
 */
export const agentBundleSchema = z.object({
  version: z.literal('1'),
  exportedAt: z.string().datetime(),
  agents: z.array(bundledAgentSchema).min(1).max(100),
});

/**
 * Import request — POST /agents/import
 * `conflictMode` defaults to `skip` so re-importing an existing bundle
 * can't accidentally overwrite production data. Callers must explicitly
 * opt-in to `overwrite`.
 */
export const importAgentsSchema = z.object({
  bundle: agentBundleSchema,
  conflictMode: z.enum(['skip', 'overwrite']).default('skip'),
});

// ============================================================================
// Workflow Schemas
// ============================================================================

/** Conditional edge within a workflow DAG */
const conditionalEdgeSchema = z.object({
  targetStepId: z.string().min(1, 'Target step ID is required'),
  condition: z.string().max(1000).optional(),
  maxRetries: z.number().int().min(1).max(10).optional(),
  _layout: z
    .object({
      controlPointX: z.number(),
      controlPointY: z.number(),
    })
    .optional(),
});

/** Single workflow step */
const workflowStepSchema = z.object({
  id: z.string().min(1, 'Step ID is required'),
  name: z.string().min(1, 'Step name is required').max(100),
  // Operator-facing context surfaced on hover and in the expanded trace
  // row. Optional — short, self-explanatory steps don't need it. Capped at
  // 500 chars so the tooltip body stays legible and authors don't paste
  // essays here. `.trim()` discards leading/trailing whitespace so a
  // blank-line paste doesn't persist.
  description: z.string().trim().max(500).optional(),
  type: z.enum(KNOWN_STEP_TYPES, {
    message: `Step type must be one of: ${KNOWN_STEP_TYPES.join(', ')}`,
  }),
  config: z.record(z.string(), z.unknown()),
  nextSteps: z.array(conditionalEdgeSchema).default([]),
});

/** Complete workflow definition */
export const workflowDefinitionSchema = z.object({
  steps: z.array(workflowStepSchema).min(1, 'Workflow must have at least one step'),
  entryStepId: z.string().min(1, 'Entry step ID is required'),
  errorStrategy: z.enum(['retry', 'fallback', 'skip', 'fail']),
});

/**
 * Runtime shape of an `AiWorkflowVersion` row's `snapshot` JSON column.
 * Use `safeParse` at read time before passing to the engine.
 */
export const workflowVersionSnapshotSchema = workflowDefinitionSchema;

/**
 * Publish-draft request body
 * (POST /api/v1/admin/orchestration/workflows/:id/publish).
 */
export const publishWorkflowSchema = z.object({
  changeSummary: z
    .string()
    .trim()
    .max(500, 'Change summary must be less than 500 characters')
    .optional(),
});

/**
 * Workflow version IDs come from two sources: `cuid()` for rows inserted by
 * the version-service, and `gen_random_uuid()::text` for rows backfilled
 * from the legacy `workflowDefinitionHistory` column at migration time.
 * Validate either format — strictly, but loose enough to accept both.
 */
export const workflowVersionIdSchema = z
  .string()
  .regex(
    /^(c[a-z0-9]{24}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/,
    'Invalid version id'
  );

/**
 * Rollback request body
 * (POST /api/v1/admin/orchestration/workflows/:id/rollback).
 */
export const rollbackWorkflowSchema = z.object({
  targetVersionId: workflowVersionIdSchema,
  changeSummary: z
    .string()
    .trim()
    .max(500, 'Change summary must be less than 500 characters')
    .optional(),
});

/**
 * Dry-run body (POST /api/v1/admin/orchestration/workflows/:id/dry-run).
 *
 * `target` selects which definition to validate. Defaults to the currently
 * published version (back-compat). `'draft'` validates `draftDefinition`
 * — errors if no draft exists. `'version'` requires `versionId`.
 */
export const dryRunWorkflowBodySchema = z
  .object({
    inputData: z.record(z.string(), z.unknown()),
    target: z.enum(['published', 'draft', 'version']).default('published'),
    versionId: workflowVersionIdSchema.optional(),
  })
  .refine((v) => v.target !== 'version' || !!v.versionId, {
    message: 'versionId is required when target is "version"',
    path: ['versionId'],
  });

/**
 * The stored workflow a definition was copied from, and the version it was
 * copied at (§122 t-900): a custom template applied in the builder, a
 * duplicated workflow. Checked under erasure's locks, so a copy taken before
 * an erasure scrubbed its source is refused with 412.
 */
export const copiedFromSchema = z.object({
  workflowId: cuidSchema,
  definitionVersion: z.string().min(1).max(200),
});

/**
 * Create workflow schema (POST /api/v1/admin/orchestration/workflows)
 */
export const createWorkflowSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Name is required')
    .max(100, 'Name must be less than 100 characters'),

  slug: slugSchema.pipe(z.string().max(100, 'Slug must be less than 100 characters')),

  description: z
    .string()
    .trim()
    .min(1, 'Description is required')
    .max(5000, 'Description must be less than 5000 characters'),

  workflowDefinition: workflowDefinitionSchema,

  copiedFrom: copiedFromSchema.optional(),

  patternsUsed: z.array(z.number().int().positive('Pattern number must be positive')).default([]),

  isActive: z.boolean().default(true),

  isTemplate: z.boolean().default(false),

  // Per-execution cost cap (USD) — runaway-loop guard from improvement
  // #39. When set, every execution of this workflow inherits this cap
  // (unless the caller passes an explicit `budgetLimitUsd` override).
  // Null on create falls back to
  // AiOrchestrationSettings.defaultMaxCostPerExecutionUsd.
  maxCostPerExecutionUsd: z
    .number()
    .min(0.01, 'Per-execution cap must be at least $0.01')
    .max(10000, 'Per-execution cap must be at most $10,000')
    .nullable()
    .optional(),

  metadata: metadataSchema,
});

/**
 * Update workflow schema (PATCH /api/v1/admin/orchestration/workflows/[id]).
 *
 * `draftDefinition` writes to the in-progress draft. The published version
 * is never overwritten by PATCH — promote a draft via POST /publish.
 */
export const updateWorkflowSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Name cannot be empty')
    .max(100, 'Name must be less than 100 characters')
    .optional(),

  slug: slugSchema.pipe(z.string().max(100, 'Slug must be less than 100 characters')).optional(),

  description: z
    .string()
    .trim()
    .min(1, 'Description cannot be empty')
    .max(5000, 'Description must be less than 5000 characters')
    .optional(),

  draftDefinition: workflowDefinitionSchema.nullable().optional(),

  patternsUsed: z.array(z.number().int().positive('Pattern number must be positive')).optional(),

  isActive: z.boolean().optional(),

  isTemplate: z.boolean().optional(),

  // Per-execution cost cap (USD) — see createWorkflowSchema for the
  // framing. Nullable on update so admins can clear the override and
  // fall back to the org default.
  maxCostPerExecutionUsd: z
    .number()
    .min(0.01, 'Per-execution cap must be at least $0.01')
    .max(10000, 'Per-execution cap must be at most $10,000')
    .nullable()
    .optional(),

  metadata: metadataSchema,
});

// ============================================================================
// Chat Schemas
// ============================================================================

/**
 * Chat message input schema (POST /api/v1/admin/orchestration/chat)
 */
export const chatMessageSchema = z.object({
  agentId: cuidSchema,

  conversationId: z.string().optional(),

  message: z
    .string()
    .trim()
    .min(1, 'Message is required')
    .max(50000, 'Message must be less than 50000 characters'),

  contextType: z.string().max(50).optional(),

  contextId: z.string().max(100).optional(),
});

// ============================================================================
// Workflow Execution Schemas
// ============================================================================

/**
 * Start workflow execution schema (POST /api/v1/admin/orchestration/workflows/[id]/execute)
 */
export const workflowExecutionSchema = z.object({
  workflowId: cuidSchema,

  inputData: z.record(z.string(), z.unknown()),

  budgetLimitUsd: z
    .number()
    .positive('Budget limit must be positive')
    .max(1000, 'Budget limit must be at most $1,000')
    .optional(),
});

// ============================================================================
// Evaluation Schemas
// ============================================================================

/** Evaluation status enum */
const evaluationStatusSchema = z.enum(['draft', 'in_progress', 'completed', 'archived']);

/**
 * Create evaluation session schema (POST /api/v1/admin/orchestration/evaluations)
 */
export const evaluationSessionSchema = z.object({
  agentId: cuidSchema,

  title: z
    .string()
    .trim()
    .min(1, 'Title is required')
    .max(200, 'Title must be less than 200 characters'),

  description: z
    .string()
    .trim()
    .max(5000, 'Description must be less than 5000 characters')
    .optional(),

  status: evaluationStatusSchema.default('draft'),

  metadata: metadataSchema,
});

// ============================================================================
// Knowledge Base Schemas
// ============================================================================

/** Chunk type enum */
const chunkTypeSchema = z.enum([
  'pattern_section',
  'pattern_overview',
  'glossary',
  'composition_recipe',
  'selection_guide',
  'cost_reference',
  'context_engineering',
  'emerging_concepts',
  'ecosystem',
]);

/**
 * Knowledge search schema (GET /api/v1/admin/orchestration/knowledge/search)
 */
/** Document scope enum — "system" for built-in patterns, "app" for user uploads */
const documentScopeSchema = z.enum(['system', 'app']);

export const knowledgeSearchSchema = z.object({
  query: z
    .string()
    .trim()
    .min(1, 'Search query is required')
    .max(1000, 'Search query must be less than 1000 characters'),

  chunkType: chunkTypeSchema.optional(),

  patternNumber: z.coerce.number().int().positive().optional(),

  scope: documentScopeSchema.optional(),

  /**
   * When set, route the search through the agent's knowledge-access resolver
   * so the admin sees results as that agent would. Acts as a preview tool —
   * lets operators verify their tag/doc grants without spinning up a chat.
   */
  agentId: cuidSchema.optional(),

  limit: z.coerce
    .number()
    .int('Limit must be an integer')
    .positive('Limit must be positive')
    .max(50, 'Maximum limit is 50')
    .default(10),
});

/**
 * Document upload schema (POST /api/v1/admin/orchestration/knowledge/documents)
 */
export const documentUploadSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Name is required')
    .max(200, 'Name must be less than 200 characters'),

  fileName: z
    .string()
    .min(1, 'File name is required')
    .max(500, 'File name must be less than 500 characters')
    .regex(
      /\.(md|txt|pdf|json|csv|html|epub|docx)$/i,
      'File must be .md, .txt, .pdf, .json, .csv, .html, .epub, or .docx'
    ),

  fileHash: z
    .string()
    .min(64, 'File hash must be a SHA-256 hex string')
    .max(64, 'File hash must be a SHA-256 hex string')
    .regex(/^[a-f0-9]{64}$/, 'File hash must be a valid SHA-256 hex string'),
});

// ============================================================================
// Cost Tracking Schemas
// ============================================================================

/** Cost operation enum */
const costOperationSchema = z.enum(['chat', 'tool_call', 'embedding', 'evaluation']);

/**
 * Cost query schema (GET /api/v1/admin/orchestration/costs)
 */
export const costQuerySchema = z.object({
  startDate: z.coerce.date({ message: 'Start date is required' }),

  endDate: z.coerce.date({ message: 'End date is required' }),

  agentId: cuidSchema.optional(),

  provider: z.string().max(50).optional(),

  operation: costOperationSchema.optional(),

  ...paginationQuerySchema.shape,
});

// ============================================================================
// Provider Config Schemas
// ============================================================================

/** Provider type enum */
const providerTypeSchema = z.enum(['anthropic', 'openai-compatible', 'voyage']);

/**
 * Provider config schema (POST /api/v1/admin/orchestration/providers)
 */
/** Workflow status enum for listExecutionsQuerySchema filters and runtime validation. */
export const executionStatusSchema = z.enum([
  'pending',
  'running',
  'paused_for_approval',
  'completed',
  'failed',
  'cancelled',
]);

/**
 * Shared SSRF guard applied to provider `baseUrl` values on create and
 * update. The check depends on `isLocal` — loopback targets are only
 * allowed for rows explicitly flagged `isLocal: true`. Cloud metadata,
 * RFC1918, link-local, and IPv6 unique-local ranges are rejected for
 * every row regardless of flag.
 *
 * The full allow/deny logic lives in `lib/security/safe-url.ts`; this
 * helper just adapts it to Zod's `superRefine` callback.
 */
function refineProviderBaseUrl(
  data: { baseUrl?: string | null; isLocal?: boolean },
  ctx: z.RefinementCtx
): void {
  if (!data.baseUrl) return;
  const result = checkSafeProviderUrl(data.baseUrl, { allowLoopback: data.isLocal === true });
  if (!result.ok) {
    ctx.addIssue({
      code: 'custom',
      path: ['baseUrl'],
      message: result.message ?? 'Base URL is not allowed',
    });
  }
}

export const providerConfigSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'Name is required')
      .max(100, 'Name must be less than 100 characters'),

    slug: slugSchema.pipe(z.string().max(50, 'Slug must be less than 50 characters')),

    providerType: providerTypeSchema,

    baseUrl: z
      .string()
      .url('Base URL must be a valid URL')
      .max(500, 'Base URL must be less than 500 characters')
      .optional(),

    apiKeyEnvVar: z
      .string()
      .max(100, 'Environment variable name must be less than 100 characters')
      .regex(/^[A-Z][A-Z0-9_]*$/, 'Environment variable must be SCREAMING_SNAKE_CASE')
      .optional(),

    isLocal: z.boolean().default(false),
    // "Trusted with confidential content" (§130): what `approved_only` sends to.
    trustedForConfidential: z.boolean().default(false),

    isActive: z.boolean().default(true),

    /** Where the vendor processes data; read by an org's provider policy (§120 t-742). */
    jurisdiction: jurisdictionSchema.optional(),

    metadata: metadataSchema,

    timeoutMs: z
      .number()
      .int('Timeout must be an integer')
      .min(1000, 'Timeout must be at least 1 second')
      .max(300_000, 'Timeout must be at most 5 minutes')
      .optional(),

    maxRetries: z
      .number()
      .int('Max retries must be an integer')
      .min(0, 'Max retries must be non-negative')
      .max(10, 'Max retries must be at most 10')
      .optional(),
  })
  .superRefine(refineProviderBaseUrl);

/**
 * Update provider config schema (PATCH /api/v1/admin/orchestration/providers/[id])
 *
 * All fields optional. Same env-var regex as `providerConfigSchema` so the
 * `apiKeyEnvVar` contract can never be loosened on update.
 */
export const updateProviderConfigSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'Name cannot be empty')
      .max(100, 'Name must be less than 100 characters')
      .optional(),

    slug: slugSchema.pipe(z.string().max(50, 'Slug must be less than 50 characters')).optional(),

    providerType: providerTypeSchema.optional(),

    baseUrl: z
      .string()
      .url('Base URL must be a valid URL')
      .max(500, 'Base URL must be less than 500 characters')
      .nullable()
      .optional(),

    apiKeyEnvVar: z
      .string()
      .max(100, 'Environment variable name must be less than 100 characters')
      .regex(/^[A-Z][A-Z0-9_]*$/, 'Environment variable must be SCREAMING_SNAKE_CASE')
      .nullable()
      .optional(),

    isLocal: z.boolean().optional(),
    trustedForConfidential: z.boolean().optional(),

    isActive: z.boolean().optional(),

    /** `null` clears it: the provider then matches no jurisdiction restriction. */
    jurisdiction: jurisdictionSchema.nullable().optional(),

    metadata: metadataSchema,

    timeoutMs: z
      .number()
      .int('Timeout must be an integer')
      .min(1000, 'Timeout must be at least 1 second')
      .max(300_000, 'Timeout must be at most 5 minutes')
      .nullable()
      .optional(),

    maxRetries: z
      .number()
      .int('Max retries must be an integer')
      .min(0, 'Max retries must be non-negative')
      .max(10, 'Max retries must be at most 10')
      .nullable()
      .optional(),
  })
  .superRefine(refineProviderBaseUrl);

/** List providers query schema — GET /api/v1/admin/orchestration/providers */
export const listProvidersQuerySchema = paginationQuerySchema.extend({
  isActive: queryBooleanSchema.optional(),
  providerType: providerTypeSchema.optional(),
  isLocal: queryBooleanSchema.optional(),
  q: z.string().trim().max(200).optional(),
});

// ============================================================================
// Agent Profiles — inheritable persona / brand voice / guardrails library
// ============================================================================
// Profiles supply default text for any agent that points at them. Agents
// can override or append per field via the *Mode columns on AiAgent — see
// lib/orchestration/agents/resolve-effective-prompt.ts for the rules.

/** Text length cap shared by persona / brandVoice / guardrails fields. */
const PROFILE_TEXT_MAX = 10_000;

/** Create payload — POST /api/v1/admin/orchestration/agent-profiles */
export const agentProfileFormSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Name is required')
    .max(100, 'Name must be less than 100 characters'),

  slug: slugSchema.pipe(z.string().max(80, 'Slug must be less than 80 characters')),

  description: z
    .string()
    .trim()
    .max(500, 'Description must be less than 500 characters')
    .nullable()
    .optional(),

  persona: z
    .string()
    .max(PROFILE_TEXT_MAX, `Persona must be less than ${PROFILE_TEXT_MAX} characters`)
    .nullable()
    .optional(),

  brandVoiceInstructions: z
    .string()
    .max(PROFILE_TEXT_MAX, `Brand voice must be less than ${PROFILE_TEXT_MAX} characters`)
    .nullable()
    .optional(),

  guardrails: z
    .string()
    .max(PROFILE_TEXT_MAX, `Guardrails must be less than ${PROFILE_TEXT_MAX} characters`)
    .nullable()
    .optional(),
});

/** Update payload — PATCH /api/v1/admin/orchestration/agent-profiles/[id] */
export const updateAgentProfileSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Name cannot be empty')
    .max(100, 'Name must be less than 100 characters')
    .optional(),

  // Slug intentionally not patchable — keeps URL identifiers stable; rename
  // by creating a new profile and re-pointing agents.

  description: z
    .string()
    .trim()
    .max(500, 'Description must be less than 500 characters')
    .nullable()
    .optional(),

  persona: z
    .string()
    .max(PROFILE_TEXT_MAX, `Persona must be less than ${PROFILE_TEXT_MAX} characters`)
    .nullable()
    .optional(),

  brandVoiceInstructions: z
    .string()
    .max(PROFILE_TEXT_MAX, `Brand voice must be less than ${PROFILE_TEXT_MAX} characters`)
    .nullable()
    .optional(),

  guardrails: z
    .string()
    .max(PROFILE_TEXT_MAX, `Guardrails must be less than ${PROFILE_TEXT_MAX} characters`)
    .nullable()
    .optional(),
});

/** List query — GET /api/v1/admin/orchestration/agent-profiles */
export const listAgentProfilesQuerySchema = paginationQuerySchema.extend({
  q: z.string().trim().max(200).optional(),
});

// ============================================================================
// Provider Models (Selection Matrix)
// ============================================================================

// Capability tier — what kind of work the model is for. Orthogonal to
// deploymentProfilesSchema below.
//
// `local_sovereign` was removed 2026-05-16. See
// `.context/orchestration/meta/architectural-decisions.md` §3.11. Rows
// that previously carried it are migrated to `tierRole: 'worker'` plus
// `deploymentProfiles: ['sovereign']` via
// `prisma/migrations/20260516120000_add_deployment_profiles`.
const tierRoleSchema = z.enum([
  'thinking',
  'worker',
  'infrastructure',
  'control_plane',
  'embedding',
]);

const deploymentProfileSchema = z.enum(['hosted', 'sovereign']);

const deploymentProfilesSchema = z
  .array(deploymentProfileSchema)
  .min(1, 'At least one deployment profile is required')
  .max(8);

const ratingLevelSchema = z.enum(['very_high', 'high', 'medium', 'none']);
const contextLengthLevelSchema = z.enum(['very_high', 'high', 'medium', 'n_a']);
const latencyLevelSchema = z.enum(['very_fast', 'fast', 'medium']);
const toolUseLevelSchema = z.enum(['strong', 'moderate', 'none']);
// Wire-level parameter convention. See `lib/orchestration/llm/types.ts`
// for the runtime semantics. Persisted as a nullable text column on
// `ai_provider_model.paramProfile`; null means "let the runtime derive
// it via deriveParamProfile()".
const paramProfileSchema = z.enum(['openai-legacy', 'openai-reasoning', 'anthropic', 'gemini']);
// Matrix capability set: MODEL_CAPABILITIES in types/orchestration.ts,
// read rather than copied. The copy this replaced missed `vision` and
// `documents` when they were added, so no model with either could be saved
// from the edit form (found in §136 t-1064). Intentionally excludes `unknown`
// (catalogue only; see app/api/v1/admin/orchestration/providers/[id]/test-model/route.ts
// for the wider enum used by the catalogue's test button).
const capabilitySchema = z.enum(MODEL_CAPABILITIES);
const embeddingQualitySchema = z.enum(['high', 'medium', 'budget']);

function requirePricePair(
  data: { inputCostPerMillionTokens?: number | null; outputCostPerMillionTokens?: number | null },
  ctx: z.RefinementCtx
): void {
  if (!isHalfPrice(data.inputCostPerMillionTokens, data.outputCostPerMillionTokens)) return;
  ctx.addIssue({
    code: 'custom',
    path: [missingPriceField(data.inputCostPerMillionTokens)],
    message: PRICE_PAIR_MESSAGE,
  });
}

/** POST body for creating a provider model. */
export const createProviderModelSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'Name is required')
      .max(100, 'Name must be less than 100 characters'),

    slug: slugSchema.pipe(z.string().max(80, 'Slug must be less than 80 characters')),

    providerSlug: z
      .string()
      .trim()
      .min(1, 'Provider slug is required')
      .max(50, 'Provider slug must be less than 50 characters')
      .regex(
        /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
        'Provider slug must be lowercase alphanumeric with hyphens'
      ),

    modelId: z
      .string()
      .trim()
      .min(1, 'Model ID is required')
      .max(100, 'Model ID must be less than 100 characters'),

    description: z
      .string()
      .trim()
      .min(1, 'Description is required')
      .max(2000, 'Description must be less than 2000 characters'),

    capabilities: z.array(capabilitySchema).min(1).default(['chat']),
    tierRole: tierRoleSchema,
    deploymentProfiles: deploymentProfilesSchema.default(['hosted']),
    reasoningDepth: ratingLevelSchema,
    latency: latencyLevelSchema,
    costEfficiency: ratingLevelSchema,
    contextLength: contextLengthLevelSchema,
    toolUse: toolUseLevelSchema,
    paramProfile: paramProfileSchema.nullable().optional(),
    bestRole: z
      .string()
      .trim()
      .min(1, 'Best role is required')
      .max(200, 'Best role must be less than 200 characters'),

    // Embedding-specific (optional)
    dimensions: z.number().int().positive().optional(),
    schemaCompatible: z.boolean().optional(),
    costPerMillionTokens: z.number().nonnegative().optional(),
    inputCostPerMillionTokens: splitPriceSchema.optional(),
    outputCostPerMillionTokens: splitPriceSchema.optional(),
    hasFreeTier: z.boolean().optional(),
    local: z.boolean().default(false),
    quality: embeddingQualitySchema.optional(),
    strengths: z.string().trim().max(500).optional(),
    setup: z.string().trim().max(500).optional(),

    isActive: z.boolean().default(true),

    metadata: metadataSchema,
  })
  .superRefine(requirePricePair);

/**
 * The day a vendor retires a model (§136 t-1064), as `YYYY-MM-DD`, read as the
 * UTC midnight that begins it. A day, not a timestamp: vendors announce days.
 */
export const retirementDaySchema = z
  .string()
  .trim()
  .transform((day, ctx) => {
    const date = parseRetirementDate(day);
    if (date === null) {
      ctx.addIssue({ code: 'custom', message: 'Retirement date must be a day, as YYYY-MM-DD' });
      return z.NEVER;
    }
    return date;
  });

/** PATCH body for updating a provider model. All fields optional. */
export const updateProviderModelSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Name is required')
    .max(100, 'Name must be less than 100 characters')
    .optional(),

  slug: slugSchema.pipe(z.string().max(80, 'Slug must be less than 80 characters')).optional(),

  providerSlug: z
    .string()
    .trim()
    .min(1, 'Provider slug is required')
    .max(50, 'Provider slug must be less than 50 characters')
    .optional(),

  modelId: z
    .string()
    .trim()
    .min(1, 'Model ID is required')
    .max(100, 'Model ID must be less than 100 characters')
    .optional(),

  description: z
    .string()
    .trim()
    .min(1, 'Description is required')
    .max(2000, 'Description must be less than 2000 characters')
    .optional(),

  capabilities: z.array(capabilitySchema).min(1).optional(),
  tierRole: tierRoleSchema.optional(),
  deploymentProfiles: deploymentProfilesSchema.optional(),
  reasoningDepth: ratingLevelSchema.optional(),
  latency: latencyLevelSchema.optional(),
  costEfficiency: ratingLevelSchema.optional(),
  contextLength: contextLengthLevelSchema.optional(),
  toolUse: toolUseLevelSchema.optional(),
  paramProfile: paramProfileSchema.nullable().optional(),
  bestRole: z
    .string()
    .trim()
    .min(1, 'Best role is required')
    .max(200, 'Best role must be less than 200 characters')
    .optional(),

  // Embedding-specific (optional)
  dimensions: z.number().int().positive().nullable().optional(),
  schemaCompatible: z.boolean().nullable().optional(),
  costPerMillionTokens: z.number().nonnegative().nullable().optional(),
  inputCostPerMillionTokens: splitPriceSchema.nullable().optional(),
  outputCostPerMillionTokens: splitPriceSchema.nullable().optional(),
  hasFreeTier: z.boolean().nullable().optional(),
  local: z.boolean().optional(),
  quality: embeddingQualitySchema.nullable().optional(),
  strengths: z.string().trim().max(500).nullable().optional(),
  setup: z.string().trim().max(500).nullable().optional(),

  isActive: z.boolean().optional(),

  // Vendor retirement (§136 t-1064). `null` clears. The replacement's
  // same-provider and capability rules span two rows, so the route checks them
  // (`checkReplacement`), not this schema.
  retiresAt: retirementDaySchema.nullable().optional(),
  replacementId: cuidSchema.nullable().optional(),

  metadata: metadataSchema,
});

/**
 * POST body for previewing or running the model move (§136 t-1066): the
 * catalogue row every use moves to. Whether it qualifies spans two rows, so
 * the route checks it (`checkReplacement`), not this schema.
 */
export const moveModelUsesSchema = z.object({
  replacementId: cuidSchema,
});

/**
 * POST body for the bulk-create endpoint. Each row mirrors
 * `createProviderModelSchema` but `slug` and `providerSlug` come
 * from the top-level envelope so the operator can't accidentally
 * mix providers in one batch.
 */
const bulkProviderModelRowSchema = z
  .object({
    modelId: z
      .string()
      .trim()
      .min(1, 'Model ID is required')
      .max(100, 'Model ID must be less than 100 characters'),
    name: z
      .string()
      .trim()
      .min(1, 'Name is required')
      .max(100, 'Name must be less than 100 characters'),
    description: z
      .string()
      .trim()
      .max(2000, 'Description must be less than 2000 characters')
      .default(''),
    capabilities: z.array(capabilitySchema).min(1).default(['chat']),
    tierRole: tierRoleSchema,
    deploymentProfiles: deploymentProfilesSchema.default(['hosted']),
    reasoningDepth: ratingLevelSchema,
    latency: latencyLevelSchema,
    costEfficiency: ratingLevelSchema,
    contextLength: contextLengthLevelSchema,
    toolUse: toolUseLevelSchema,
    paramProfile: paramProfileSchema.nullable().optional(),
    bestRole: z
      .string()
      .trim()
      .min(1, 'Best role is required')
      .max(200, 'Best role must be less than 200 characters'),
    dimensions: z.number().int().positive().optional(),
    schemaCompatible: z.boolean().optional(),
    costPerMillionTokens: z.number().nonnegative().optional(),
    inputCostPerMillionTokens: splitPriceSchema.optional(),
    outputCostPerMillionTokens: splitPriceSchema.optional(),
    hasFreeTier: z.boolean().optional(),
    local: z.boolean().default(false),
    quality: embeddingQualitySchema.optional(),
    strengths: z.string().trim().max(500).optional(),
    setup: z.string().trim().max(500).optional(),
  })
  .superRefine(requirePricePair);

export const bulkCreateProviderModelsSchema = z.object({
  providerSlug: z
    .string()
    .trim()
    .min(1, 'Provider slug is required')
    .max(50, 'Provider slug must be less than 50 characters')
    .regex(
      /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
      'Provider slug must be lowercase alphanumeric with hyphens'
    ),
  models: z
    .array(bulkProviderModelRowSchema)
    .min(1, 'At least one model is required')
    .max(50, 'Bulk add is capped at 50 models per request'),
});

/** List provider models query — GET /api/v1/admin/orchestration/provider-models */
export const listProviderModelsQuerySchema = paginationQuerySchema.extend({
  isActive: queryBooleanSchema.optional(),
  tierRole: tierRoleSchema.optional(),
  capability: capabilitySchema.optional(),
  providerSlug: z.string().trim().max(50).optional(),
  q: z.string().trim().max(200).optional(),
});

export type CreateProviderModelInput = z.infer<typeof createProviderModelSchema>;
export type UpdateProviderModelInput = z.infer<typeof updateProviderModelSchema>;
export type ListProviderModelsQuery = z.infer<typeof listProviderModelsQuerySchema>;

/** List workflows query schema — GET /api/v1/admin/orchestration/workflows */
export const listWorkflowsQuerySchema = paginationQuerySchema.extend({
  isActive: queryBooleanSchema.optional(),
  isTemplate: queryBooleanSchema.optional(),
  isSystem: queryBooleanSchema.optional(),
  slug: z.string().trim().max(100).optional(),
  q: z.string().trim().max(200).optional(),
});

/** List executions query schema — used by future engine GET endpoints. */
export const listExecutionsQuerySchema = paginationQuerySchema.extend({
  workflowId: cuidSchema.optional(),
  userId: z.string().trim().max(100).optional(),
  status: executionStatusSchema.optional(),
  startDate: z.coerce.date().optional(),
  endDate: z.coerce.date().optional(),
});

/**
 * Query schema for GET /api/v1/admin/orchestration/executions/counts.
 *
 * `statuses` is a comma-separated list of `executionStatusSchema` values.
 * The CSV is split, trimmed, de-duplicated, and validated as a strict
 * `WorkflowStatus[]`. Capped at 10 entries to keep the `IN (...)` clause
 * bounded — there are only 6 statuses today, the cap is forward-defensive.
 */
export const executionCountsQuerySchema = z.object({
  statuses: z
    .string()
    .min(1, 'statuses is required')
    .transform((csv) =>
      Array.from(
        new Set(
          csv
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        )
      )
    )
    .pipe(
      z
        .array(executionStatusSchema)
        .min(1, 'statuses must contain at least one value')
        .max(10, 'At most 10 statuses')
    ),
});

/**
 * Response body shape (the `data` field inside the standard envelope) for
 * `GET /executions/counts`. Used client-side to validate the fetch body
 * before reading `counts` — a malformed payload should keep the last-known
 * badge value rather than silently rendering garbage.
 *
 * The response only contains the statuses requested in the query string
 * (not all six), so keys are validated as a *subset* of the enum via
 * `superRefine` rather than a fully-keyed `z.record(enum, …)` — the latter
 * would require every enum value to be present.
 */
export const executionCountsResponseSchema = z.object({
  counts: z.record(z.string(), z.number().int().nonnegative()).superRefine((counts, ctx) => {
    for (const key of Object.keys(counts)) {
      if (!executionStatusSchema.safeParse(key).success) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `Unknown status key: ${key}`,
        });
      }
    }
  }),
});

export type ExecutionCountsResponse = z.infer<typeof executionCountsResponseSchema>;

/**
 * Query schema for the admin approval-history endpoint.
 *
 * `format=csv` switches the response to a CSV attachment and bypasses
 * pagination — exports always include every matching row up to
 * `MAX_HISTORY_ROWS` in the route. JSON requests are paginated.
 */
export const approvalHistoryQuerySchema = paginationQuerySchema.extend({
  decision: z.enum(['approved', 'rejected']).optional(),
  medium: z.enum(['admin', 'token']).optional(),
  q: z.string().trim().max(200).optional(),
  dateFrom: z.coerce.date().optional(),
  dateTo: z.coerce.date().optional(),
  format: z.enum(['json', 'csv']).optional(),
});

export type ApprovalHistoryQuery = z.infer<typeof approvalHistoryQuerySchema>;

/**
 * Execute workflow request body (POST /workflows/[id]/execute).
 *
 * Distinct from `workflowExecutionSchema` which also carries `workflowId`;
 * this schema is body-only because the route takes the workflow id from
 * the URL.
 */
/** Max serialised size for workflow input data (256 KB). */
const MAX_INPUT_DATA_SIZE = 256 * 1024;

export const executeWorkflowBodySchema = z.object({
  inputData: z
    .record(z.string(), z.unknown())
    .refine(
      (data) => JSON.stringify(data).length <= MAX_INPUT_DATA_SIZE,
      `Input data must be at most ${MAX_INPUT_DATA_SIZE / 1024} KB`
    ),
  budgetLimitUsd: z
    .number()
    .positive('Budget limit must be positive')
    .max(1000, 'Budget limit must be at most $1,000')
    .optional(),
  // Optional scope carrier for this manual run — a trusted admin explicitly
  // choosing the scope capabilities inside the run should enforce. Threaded
  // into `ExecuteOptions.scope`; absent = unscoped (unchanged behaviour).
  scope: capabilityScopeSchema.optional(),
});

/**
 * Rerun-execution request body (POST /executions/:id/rerun).
 *
 * Both fields optional. When `versionId` is absent the server uses
 * the workflow's current `publishedVersionId`. When `budgetLimitUsd`
 * is absent the server reuses the original execution's value
 * (preserving the "same input parameters" semantics of a rerun).
 */
export const rerunExecutionBodySchema = z.object({
  versionId: cuidSchema.optional(),
  budgetLimitUsd: z
    .number()
    .positive('Budget limit must be positive')
    .max(1000, 'Budget limit must be at most $1,000')
    .optional(),
  /**
   * Let the rerun text the person who wrote in (t-770): the dialog's "Send
   * the reply to the person again". Without it a rerun texts nobody, whatever
   * the original's outcome, since a run's status says nothing reliable about
   * whether it already replied. Honoured only for a finished original.
   */
  resendReply: z.boolean().optional(),
});

/** Approve execution request body (POST /executions/[id]/approve). */
export const approveExecutionBodySchema = z.object({
  approvalPayload: z.record(z.string(), z.unknown()).optional(),
  notes: z.string().max(5000, 'Notes must be less than 5000 characters').optional(),
});

/** Reject paused execution request body (POST /executions/[id]/reject). */
export const rejectExecutionBodySchema = z.object({
  reason: z
    .string()
    .min(1, 'Reason is required')
    .max(5000, 'Reason must be less than 5000 characters'),
});

/** Retry failed step request body (POST /executions/[id]/retry-step). */
export const retryStepBodySchema = z.object({
  stepId: z.string().min(1, 'stepId is required'),
});

/**
 * Resume execution query schema (POST /workflows/[id]/execute?resumeFromExecutionId=…).
 *
 * When the engine reaches a `human_approval` step it pauses and leaves an
 * `AiWorkflowExecution` row in `paused_for_approval`. After the client
 * POSTs to `/executions/:id/approve`, it reconnects to the execute route
 * with this query parameter to stream the remaining events of the same
 * run instead of starting a new one.
 */
export const resumeExecutionQuerySchema = z.object({
  resumeFromExecutionId: cuidSchema.optional(),
});

// ============================================================================
// Session 3.3 — Chat stream, Knowledge, Conversations
// ============================================================================

/** Max single attachment size in base64 chars (~5 MB binary).
 *
 * Picked at the lowest common denominator across vision-capable
 * providers — Anthropic enforces a 5 MB hard cap on `image` source
 * blocks; OpenAI accepts up to 20 MB. Using 5 MB everywhere means no
 * server-side resize is needed before send and the same payload is
 * legal on every provider we route to.
 */
export const MAX_CHAT_ATTACHMENT_BASE64_CHARS = 7_500_000;

/** Max combined attachment payload size in base64 chars (~25 MB binary).
 *
 * Caps a single chat turn's total attachment weight to keep request
 * bodies bounded and to match the per-image cap × 5 — i.e. roughly five
 * full-size images / PDFs per turn before the validator rejects.
 */
export const MAX_CHAT_ATTACHMENT_COMBINED_BASE64_CHARS = 37_500_000;

/** Attachment validation for multimodal chat messages. */
export const chatAttachmentSchema = z.object({
  name: z.string().min(1).max(255),
  mediaType: z.enum([
    'image/jpeg',
    'image/png',
    'image/gif',
    'image/webp',
    'application/pdf',
    'text/plain',
    'text/csv',
    'text/markdown',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ]),
  data: z
    .string()
    .min(1)
    .max(MAX_CHAT_ATTACHMENT_BASE64_CHARS, 'Attachment exceeds ~5MB file size limit'), // base64-encoded; 7.5M chars ≈ 5.6MB binary
});

/** Bounded array of chat attachments — max 10 entries, max ~25 MB combined.
 *
 * The combined-size cap is enforced via `.superRefine` rather than a
 * naive `.refine` so the error message can point at the offending sum
 * with `ctx.addIssue`. Keeps request bodies bounded even when an
 * operator sends 10 attachments each at the per-item maximum.
 */
export const chatAttachmentsArraySchema = z
  .array(chatAttachmentSchema)
  .max(10, 'At most 10 attachments per message')
  .superRefine((attachments, ctx) => {
    const combined = attachments.reduce((sum, att) => sum + att.data.length, 0);
    if (combined > MAX_CHAT_ATTACHMENT_COMBINED_BASE64_CHARS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Combined attachment size exceeds ~25MB limit (${combined} base64 chars)`,
        path: [],
      });
    }
  });

/**
 * Streaming chat request body (POST /admin/orchestration/chat/stream).
 *
 * Distinct from `chatMessageSchema` which takes an `agentId` (CUID). The
 * streaming runtime takes `agentSlug` (human-readable) so the admin UI
 * can dispatch without looking up the CUID first. New schema rather
 * than mutating the existing one to avoid breaking current callers.
 */
export const chatStreamRequestSchema = z.object({
  message: z
    .string()
    .trim()
    .min(1, 'Message is required')
    .max(50000, 'Message must be less than 50000 characters'),

  agentSlug: slugSchema,

  conversationId: cuidSchema.optional(),

  contextType: z.string().max(50).optional(),

  contextId: z.string().max(100).optional(),

  entityContext: z.record(z.string().max(100), z.unknown()).optional(),

  /** File attachments (images, documents) — max 10 per message, ~25 MB combined. */
  attachments: chatAttachmentsArraySchema.optional(),

  /**
   * Admin-only: when true, the streaming handler attaches a `trace` field
   * to each `capability_result` event (validated args, latency, success)
   * and persists a `toolCalls[]` array on the assistant message metadata.
   * Defaults to false — consumer routes never set this, so internal
   * arguments and scores cannot leak through public surfaces.
   */
  includeTrace: z.boolean().optional(),
});

/**
 * List conversations query (GET /admin/orchestration/conversations).
 *
 * Results are always scoped to the calling admin's `session.user.id`; there
 * is no cross-user listing endpoint. The export endpoint shares this scope,
 * so filters accepted here can be forwarded there safely.
 */
export const listConversationsQuerySchema = paginationQuerySchema.extend({
  agentId: cuidSchema.optional(),
  isActive: queryBooleanSchema.optional(),
  q: z.string().trim().min(1).max(200).optional(),
  /** Full-text search across message content (case-insensitive). */
  messageSearch: z.string().trim().min(1).max(500).optional(),
  /** Filter by tag (exact match on any tag in the array). */
  tag: z.string().trim().min(1).max(100).optional(),
  /** ISO 8601 date — conversations updated on or after this date. */
  dateFrom: z.string().datetime().optional(),
  /** ISO 8601 date — conversations updated on or before this date. */
  dateTo: z.string().datetime().optional(),
});

/** Update conversation schema (PATCH /admin/orchestration/conversations/[id]). */
export const updateConversationSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  tags: z.array(z.string().trim().min(1).max(100)).max(20, 'At most 20 tags').optional(),
  isActive: z.boolean().optional(),
});

/**
 * Export format for conversation export endpoint.
 *
 * The route unconditionally scopes results to `session.user.id`, matching
 * the list endpoint. `userId` is intentionally absent from this schema —
 * admins can only export their own conversations.
 */
export const conversationExportQuerySchema = z.object({
  format: z.enum(['json', 'csv']).default('json'),
  agentId: cuidSchema.optional(),
  isActive: queryBooleanSchema.optional(),
  /** Title substring search (case-insensitive). */
  q: z.string().trim().min(1).max(200).optional(),
  /** Full-text search across message content (case-insensitive). */
  messageSearch: z.string().trim().min(1).max(500).optional(),
  /** Filter by tag (exact match on any tag in the array). */
  tag: z.string().trim().min(1).max(100).optional(),
  dateFrom: z.string().datetime().optional(),
  dateTo: z.string().datetime().optional(),
});

/**
 * Body for `POST /api/v1/chat/conversations/:id/share` — the
 * end-user-facing consent grant for cross-user conversation access.
 *
 * - `reason` is optional free-text the owner supplied for context
 *   ("complaint about refund X"). Capped at 500 chars to keep the audit
 *   row compact. Always optional — the share itself is the consent;
 *   the reason is just context for the admin.
 * - `expiresInDays` defaults to 7 at the route level when omitted.
 *   Capped at 90 so a share doesn't outlive a typical support cycle.
 *   The route translates this to an absolute `expiresAt` timestamp
 *   before writing. A future compliance-officer role may create
 *   never-expiring shares directly via the model; that path doesn't
 *   touch this user-facing schema.
 */
export const shareConversationSchema = z.object({
  reason: z.string().trim().min(1).max(500).optional(),
  expiresInDays: z.number().int().min(1).max(90).optional(),
});

/**
 * Clear conversations body (POST /admin/orchestration/conversations/clear).
 *
 * At least one of `olderThan` or `agentId` must be supplied — an empty
 * body is rejected to prevent accidental "delete everything" calls.
 *
 * Scope:
 *   - default: caller's own conversations (`session.user.id`)
 *   - `userId`: a specific other user's conversations
 *   - `allUsers: true`: cross-user (scoped by `olderThan` / `agentId`)
 *
 * `userId` and `allUsers` are mutually exclusive.
 */
export const clearConversationsBodySchema = z
  .object({
    olderThan: z.string().datetime({ offset: true }).optional(),
    agentId: cuidSchema.optional(),
    userId: cuidSchema.optional(),
    allUsers: z.literal(true).optional(),
  })
  .refine((v) => v.olderThan !== undefined || v.agentId !== undefined, {
    message: 'At least one of `olderThan` or `agentId` must be provided',
  })
  .refine((v) => !(v.userId !== undefined && v.allUsers === true), {
    message: '`userId` and `allUsers` are mutually exclusive',
  });

/** List knowledge documents query (GET /admin/orchestration/knowledge/documents). */
export const listDocumentsQuerySchema = paginationQuerySchema.extend({
  status: z
    .enum(['pending', 'processing', 'ready', 'failed', 'pending_review', 'cleaning'])
    .optional(),
  scope: documentScopeSchema.optional(),
  q: z.string().trim().min(1).max(200).optional(),
});

/**
 * Pattern URL parameter (GET /admin/orchestration/knowledge/patterns/[number]).
 * Coerces from the string path param to a positive integer.
 */
export const getPatternParamSchema = z.object({
  number: z.coerce
    .number()
    .int('Pattern number must be an integer')
    .positive('Pattern number must be positive'),
});

// ============================================================================
// Session 3.4 — Costs & Evaluations
// ============================================================================

/** Maximum span for a cost breakdown query — one year. Prevents unbounded scans. */
const COST_BREAKDOWN_MAX_SPAN_DAYS = 366;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Cost breakdown query (GET /admin/orchestration/costs).
 *
 * Requires an explicit date range and `groupBy` axis. The range is
 * capped at ~1 year to prevent unbounded `AiCostLog` scans.
 */
export const costBreakdownQuerySchema = z
  .object({
    agentId: cuidSchema.optional(),
    dateFrom: z.coerce.date({ message: 'dateFrom is required and must be a valid date' }),
    dateTo: z.coerce.date({ message: 'dateTo is required and must be a valid date' }),
    groupBy: z.enum(['day', 'agent', 'model']),
  })
  .refine((v) => v.dateTo.getTime() >= v.dateFrom.getTime(), {
    message: 'dateTo must be on or after dateFrom',
    path: ['dateTo'],
  })
  .refine(
    (v) => v.dateTo.getTime() - v.dateFrom.getTime() <= COST_BREAKDOWN_MAX_SPAN_DAYS * MS_PER_DAY,
    {
      message: `Date range must be at most ${COST_BREAKDOWN_MAX_SPAN_DAYS} days`,
      path: ['dateTo'],
    }
  );

/**
 * Per-org usage query (GET /admin/orchestration/costs/orgs, §110 t-790).
 *
 * `period` is a UTC calendar month, `YYYY-MM`; omitted, it is the current
 * one. The year starts at 1000: `Date.UTC` reads 0–99 as 1900–1999, so a
 * year below 100 would report one period and sum another. `orgId` narrows
 * the answer to one org.
 */
export const orgUsageQuerySchema = z.object({
  period: z
    .string()
    .regex(/^[1-9]\d{3}-(0[1-9]|1[0-2])$/, 'period must be a month in the form YYYY-MM')
    .optional(),
  orgId: orgIdSchema.optional(),
});

/** List evaluations query (GET /admin/orchestration/evaluations). */
export const listEvaluationsQuerySchema = paginationQuerySchema.extend({
  agentId: cuidSchema.optional(),
  status: evaluationStatusSchema.optional(),
  q: z.string().trim().min(1).max(200).optional(),
});

/**
 * Create evaluation session body (POST /admin/orchestration/evaluations).
 *
 * Narrower than `evaluationSessionSchema` — new sessions always start
 * as `draft`; status transitions happen via PATCH / the `/complete`
 * endpoint.
 */
export const createEvaluationSchema = z.object({
  agentId: cuidSchema,

  title: z
    .string()
    .trim()
    .min(1, 'Title is required')
    .max(200, 'Title must be less than 200 characters'),

  description: z
    .string()
    .trim()
    .max(5000, 'Description must be less than 5000 characters')
    .optional(),

  metadata: metadataSchema,
});

/**
 * Update evaluation session body (PATCH /admin/orchestration/evaluations/:id).
 *
 * Cannot set `status: 'completed'` — completion goes through the
 * `/complete` endpoint so the AI analysis and status flip are atomic.
 * At least one field must be present (empty body rejected).
 */
export const updateEvaluationSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1, 'Title is required')
      .max(200, 'Title must be less than 200 characters')
      .optional(),
    description: z
      .string()
      .trim()
      .max(5000, 'Description must be less than 5000 characters')
      .optional(),
    status: z.enum(['draft', 'in_progress', 'archived']).optional(),
    startedAt: z.string().datetime().optional(),
    metadata: metadataSchema,
  })
  .refine(
    (v) =>
      v.title !== undefined ||
      v.description !== undefined ||
      v.status !== undefined ||
      v.startedAt !== undefined ||
      v.metadata !== undefined,
    { message: 'At least one field must be provided' }
  );

/**
 * Evaluation logs query (GET /admin/orchestration/evaluations/:id/logs).
 *
 * Cursor pagination: pass `before` (a positive integer `sequenceNumber`)
 * to return only rows with a strictly smaller sequence number. Results
 * are always returned in ascending `sequenceNumber` order, so this
 * cursor matches the display order exactly — no CUID lexicographic-vs-
 * numeric-order divergence.
 */
export const evaluationLogsQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(500).default(100),
  before: z.coerce.number().int().positive().optional(),
});

/**
 * Complete evaluation body (POST /admin/orchestration/evaluations/:id/complete).
 *
 * Empty object today; kept as a schema so the route can call
 * `validateRequestBody` consistently and so future options (e.g.
 * `{ model?: string }`) land without breaking the route signature.
 */
export const completeEvaluationBodySchema = z.object({}).passthrough();

/**
 * Rescore evaluation body (POST /admin/orchestration/evaluations/:id/rescore).
 *
 * Empty body — same shape as complete. Future options (e.g. forcing a
 * different judge model than the env-configured default) can land here.
 */
export const rescoreEvaluationBodySchema = z.object({}).passthrough();

// ============================================================================
// Orchestration Settings (Phase 4 Session 4.4)
// ============================================================================

/**
 * Partial update for the singleton `AiOrchestrationSettings` row.
 *
 * Only the fields that appear on the request body are touched on the row.
 * `defaultModels` is partial-patchable — the server merges with the
 * existing map so admins can change a single task at a time.
 *
 * `.superRefine` delegates to `validateTaskDefaults()` in the model
 * registry so unknown model ids are rejected at the boundary.
 */
/**
 * Runtime validator for the `defaultModels` JSON column read from
 * `AiOrchestrationSettings`. Parses a `Prisma.JsonValue` into a
 * `Record<string, string>` so the route handler can merge stored values into
 * the computed defaults without a blind `as` cast. Unknown shapes (null,
 * array, primitives) collapse to `{}` at the call site via `.catch({})`.
 */
export const storedDefaultModelsSchema = z.record(z.string(), z.string()).catch({});

/**
 * Zod schema for knowledge-search weight configuration.
 *
 * All four fields are optional so admins can persist a partial override —
 * for example `{ hybridEnabled: true, bm25Weight: 1.0 }` without setting
 * the legacy vector-only weights. `resolveSearchWeights` in
 * `lib/orchestration/knowledge/search.ts` falls back to built-in defaults
 * for any field that is absent.
 */
export const searchConfigSchema = z.object({
  keywordBoostWeight: z
    .number()
    .min(-0.2, 'Keyword boost must be at least -0.2')
    .max(0, 'Keyword boost must be non-positive (it reduces cosine distance for matches)')
    .optional(),
  vectorWeight: z
    .number()
    .min(0.1, 'Vector weight must be at least 0.1')
    .max(2.0, 'Vector weight must be at most 2.0')
    .optional(),
  hybridEnabled: z.boolean().optional(),
  bm25Weight: z
    .number()
    .min(0.1, 'BM25 weight must be at least 0.1')
    .max(2.0, 'BM25 weight must be at most 2.0')
    .optional(),
});

const escalationEmailAddressSchema = z.string().email('Each entry must be a valid email address');

/** Escalation notification routing configuration. */
export const escalationConfigSchema = z.object({
  // Empty is readable, though never writable: erasing the list's only
  // recipient leaves it empty and keeps the webhook (t-791), and a stored
  // value this read rejects is one the form cannot show — so its next save
  // would silently drop the webhook too (#553). The write schema below still
  // requires an address.
  emailAddresses: z.array(escalationEmailAddressSchema).max(20, 'At most 20 email addresses'),
  // Syntax only — deliberately NOT the SSRF refine. This schema is what READS
  // the stored config, and a value that fails here is a value the settings API
  // cannot return, the form cannot display, and the operator therefore cannot
  // see or correct. Worse, the form rebuilds the whole config blob on save, so
  // an absent webhookUrl is written back as absent — silently destroying a URL
  // the operator never chose to remove. See `escalationConfigWriteSchema` for
  // the guard, and `notifyEscalation` for the dispatch-time re-check (#553).
  webhookUrl: z.string().url('Must be a valid URL').max(2000).optional(),
  notifyOnPriority: z.enum(['all', 'high', 'medium_and_above']).default('all'),
});

/**
 * Escalation config as accepted from an API caller.
 *
 * The SSRF refine lives here rather than on the read schema, mirroring how
 * provider `baseUrl` is handled: reject at the boundary, and re-check at the
 * point of use (`notifyEscalation`) so a direct DB write or a restored backup
 * bundle is still guarded. Splitting them is what lets a rejected value remain
 * visible and correctable in the UI instead of vanishing.
 *
 * `ESCALATION_WEBHOOK_ALLOW_PRIVATE=true` opts a deployment into private
 * targets for the case where the relay really is inside its own network.
 * Cloud-metadata hosts stay blocked regardless.
 */
export const escalationConfigWriteSchema = escalationConfigSchema.extend({
  emailAddresses: z
    .array(escalationEmailAddressSchema)
    .min(1, 'At least one email address is required')
    .max(20, 'At most 20 email addresses'),
  webhookUrl: z
    .string()
    .url('Must be a valid URL')
    .max(2000)
    .refine(
      // Read straight off `process.env` rather than importing `@/lib/env`:
      // twelve `'use client'` components import real values from this module
      // (admin-sidebar among them), and `lib/env.ts` documents itself as never
      // safe to pull into a client bundle. Non-`NEXT_PUBLIC_` vars resolve to
      // undefined in the browser, so a client-side parse fails closed.
      (url) =>
        isSafeProviderUrl(url, {
          // Both, and for the same reason the dispatch-time check passes both:
          // the flag expresses "internal relay", which covers a loopback
          // sidecar as well as a VPC address.
          allowPrivateNetwork: process.env.ESCALATION_WEBHOOK_ALLOW_PRIVATE === 'true',
          allowLoopback: process.env.ESCALATION_WEBHOOK_ALLOW_PRIVATE === 'true',
        }),
      'URL is not allowed (private or internal address)'
    )
    .optional(),
});

/**
 * Whether a cost-log window covers an execution window. `null` means "keep for
 * ever" on either side.
 *
 * Asymmetric on purpose: cost logs kept for ever always cover, but executions
 * kept for ever do not survive a finite cost-log window — the breakdown under
 * them empties out once the logs age past it (#839). Same rule as
 * `incoherentRetentionPair` on the org route and `warnOnIncoherentRetention`.
 */
export function costLogsOutliveExecutions(
  costLogRetentionDays: number | null,
  executionRetentionDays: number | null
): boolean {
  if (costLogRetentionDays === null) return true;
  return executionRetentionDays !== null && costLogRetentionDays >= executionRetentionDays;
}

const RETENTION_PAIR_MESSAGE =
  'Cost log retention must be at least as long as execution retention, or the cost breakdown empties out for executions you are still keeping. Lengthen it, or leave it blank to keep cost logs for ever.';

export const updateOrchestrationSettingsSchema = z
  .object({
    // `z.partialRecord` (not `z.record`) so admins can save a subset of
    // the four task slots — e.g. updating only `chat` without re-stating
    // `routing` / `reasoning` / `embeddings`. Zod 4's `z.record` with an
    // enum key is exhaustive (every enum value is required), which would
    // 400 every partial save the form makes after filtering empty slots.
    // The route handler merges the patch into the existing row, so any
    // omitted slot keeps its previously-stored value.
    defaultModels: z
      .partialRecord(z.enum(TASK_TYPES), z.string().min(1).max(200))
      .optional()
      .superRefine((val, ctx) => {
        if (!val) return;
        // `z.partialRecord` already infers `Partial<Record<TaskType, string>>`,
        // which matches what `validateTaskDefaults` accepts — no cast needed.
        const errors = validateTaskDefaults(val);
        for (const err of errors) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['defaultModels', err.task],
            message: err.message,
          });
        }
      }),
    globalMonthlyBudgetUsd: z
      .number()
      .nonnegative('Global monthly budget must be zero or positive')
      .max(1_000_000, 'Global monthly budget must be at most $1,000,000')
      .nullable()
      .optional(),
    searchConfig: searchConfigSchema.nullable().optional(),
    defaultApprovalTimeoutMs: z
      .number()
      .int()
      .positive('Approval timeout must be positive')
      .max(3_600_000, 'Approval timeout must be at most 1 hour')
      .nullable()
      .optional(),
    approvalDefaultAction: z.enum(['deny', 'allow']).nullable().optional(),
    voiceInputGloballyEnabled: z.boolean().optional(),
    imageInputGloballyEnabled: z.boolean().optional(),
    documentInputGloballyEnabled: z.boolean().optional(),
    /**
     * FK to `AiProviderModel.id` for the active embedding model. The
     * route handler validates that the id resolves to an active row
     * with `capabilities ∋ 'embedding'` and a non-null `dimensions`.
     * `null` clears the pick and falls back to the legacy resolver.
     */
    activeEmbeddingModelId: z.string().min(1).max(64).nullable().optional(),
    inputGuardMode: z.enum(['log_only', 'warn_and_continue', 'block']).nullable().optional(),
    outputGuardMode: z.enum(['log_only', 'warn_and_continue', 'block']).nullable().optional(),
    citationGuardMode: z.enum(['log_only', 'warn_and_continue', 'block']).nullable().optional(),
    webhookRetentionDays: z
      .number()
      .int()
      .positive('Webhook retention must be a positive number of days')
      .max(365, 'Webhook retention must be at most 365 days')
      .nullable()
      .optional(),
    /** `null` prunes dead-lettered deliveries on `webhookRetentionDays`. */
    webhookDlqRetentionDays: z
      .number()
      .int()
      .positive('Failed webhook retention must be a positive number of days')
      .max(365, 'Failed webhook retention must be at most 365 days')
      .nullable()
      .optional(),
    costLogRetentionDays: z
      .number()
      .int()
      .positive('Cost log retention must be a positive number of days')
      .max(365, 'Cost log retention must be at most 365 days')
      .nullable()
      .optional(),
    auditLogRetentionDays: z
      .number()
      .int()
      .positive('Audit log retention must be a positive number of days')
      .max(3650, 'Audit log retention must be at most 3650 days')
      .nullable()
      .optional(),
    executionRetentionDays: z
      .number()
      .int()
      .positive('Execution retention must be a positive number of days')
      .max(3650, 'Execution retention must be at most 3650 days')
      .nullable()
      .optional(),
    evaluationRetentionDays: z
      .number()
      .int()
      .positive('Evaluation retention must be a positive number of days')
      .max(3650, 'Evaluation retention must be at most 3650 days')
      .nullable()
      .optional(),
    maxConversationsPerUser: z
      .number()
      .int()
      .positive('Max conversations must be a positive number')
      .max(10_000, 'Max conversations must be at most 10,000')
      .nullable()
      .optional(),
    maxMessagesPerConversation: z
      .number()
      .int()
      .positive('Max messages must be a positive number')
      .max(10_000, 'Max messages must be at most 10,000')
      .nullable()
      .optional(),
    // Minutes a running step may run before the executions list flags
    // it as stuck. Hard floor of 1 stops a misconfigured 0 from
    // highlighting every row; ceiling of 1440 (24h) covers long batch
    // workflows without disabling the highlight outright.
    stuckExecutionThresholdMins: z
      .number()
      .int()
      .min(1, 'Stuck threshold must be at least 1 minute')
      .max(1440, 'Stuck threshold must be at most 1440 minutes (24h)')
      .optional(),
    // LLM privacy layer (§127). Only the modes this version builds: a mode
    // chosen before the stage could apply it would refuse every call.
    privacyMode: z.enum(PRIVACY_MODES_AVAILABLE).optional(),
    // Exclusions. Deduplicated; an entity type name or nothing.
    privacyIgnoredEntityTypes: z
      .array(z.string().regex(ENTITY_TYPE_PATTERN, 'Not an entity type name'))
      .max(100)
      .transform((types) => [...new Set(types)])
      .optional(),
    privacyProtectLocalProviders: z.boolean().optional(),
    privacyEmbeddingsPolicy: z.enum(EMBEDDINGS_POLICIES).optional(),
    // What a call holding confidential content may do, per group (§130).
    privacyConfidentialPersonal: z.enum(CONFIDENTIAL_POLICIES_BY_STRICTNESS).optional(),
    privacyConfidentialCommercial: z.enum(CONFIDENTIAL_POLICIES_BY_STRICTNESS).optional(),
    // The model for confidential messages (§130 t-1038), or null to clear it.
    // The route checks it is an active chat model on a local or trusted
    // provider: that needs the database.
    confidentialModel: z
      .object({
        providerSlug: z.string().trim().min(1).max(100),
        model: z.string().trim().min(1).max(200),
      })
      .strict()
      .nullable()
      .optional(),
    // Organisations' own AI keys (§137 t-1044). The route refuses turning it
    // on while no sealed-secret master key is configured.
    orgProviderKeysEnabled: z.boolean().optional(),
    // Write path: the refined variant, so an unsafe target is rejected at the
    // API boundary rather than only when the stored value is next used (#553).
    escalationConfig: escalationConfigWriteSchema.nullable().optional(),
    /**
     * Allowlist of origins permitted to call the embed-channel approval
     * routes. Each entry is validated as a URL and persisted as the
     * canonical `.origin` form (`scheme://host[:port]` with default
     * ports stripped, no path, no trailing slash) so it byte-matches
     * what browsers send in the `Origin` header. Without normalisation,
     * common admin inputs like `https://partner.com/` (trailing slash
     * from copy-paste) or `https://partner.com:443` (explicit default
     * port) silently never match.
     *
     * Read-side `parseEmbedAllowedOrigins` re-normalises defensively in
     * case rows were written before this schema landed (or via import).
     */
    embedAllowedOrigins: z
      .array(
        z
          .string()
          .url()
          .max(2048)
          .refine(
            (v) => {
              try {
                const u = new URL(v);
                return (
                  u.protocol === 'https:' ||
                  u.hostname === 'localhost' ||
                  u.hostname === '127.0.0.1'
                );
              } catch {
                return false;
              }
            },
            { message: 'Origin must be https or http://localhost / http://127.0.0.1' }
          )
          .transform((v) => new URL(v).origin)
      )
      .max(100, 'At most 100 allowed origins')
      .optional(),
    // Org-wide defaults for the per-execution / per-turn cost caps —
    // runaway-loop guards from improvement #39. See
    // `lib/orchestration/llm/cost-caps.ts` for the resolution chain.
    // Min 0.01 rejects an accidental 0 (which would silently block
    // every execution / turn).
    defaultMaxCostPerExecutionUsd: z
      .number()
      .min(0.01, 'Default per-execution cap must be at least $0.01')
      .max(10_000, 'Default per-execution cap must be at most $10,000')
      .nullable()
      .optional(),
    defaultMaxCostPerTurnUsd: z
      .number()
      .min(0.01, 'Default per-turn cap must be at least $0.01')
      .max(10_000, 'Default per-turn cap must be at most $10,000')
      .nullable()
      .optional(),
  })
  .refine(
    (v) =>
      v.defaultModels !== undefined ||
      v.globalMonthlyBudgetUsd !== undefined ||
      v.searchConfig !== undefined ||
      v.defaultApprovalTimeoutMs !== undefined ||
      v.approvalDefaultAction !== undefined ||
      v.inputGuardMode !== undefined ||
      v.outputGuardMode !== undefined ||
      v.citationGuardMode !== undefined ||
      v.webhookRetentionDays !== undefined ||
      v.webhookDlqRetentionDays !== undefined ||
      v.costLogRetentionDays !== undefined ||
      v.auditLogRetentionDays !== undefined ||
      v.executionRetentionDays !== undefined ||
      v.evaluationRetentionDays !== undefined ||
      v.maxConversationsPerUser !== undefined ||
      v.maxMessagesPerConversation !== undefined ||
      v.stuckExecutionThresholdMins !== undefined ||
      v.escalationConfig !== undefined ||
      v.embedAllowedOrigins !== undefined ||
      v.voiceInputGloballyEnabled !== undefined ||
      v.imageInputGloballyEnabled !== undefined ||
      v.documentInputGloballyEnabled !== undefined ||
      v.activeEmbeddingModelId !== undefined ||
      v.defaultMaxCostPerExecutionUsd !== undefined ||
      v.defaultMaxCostPerTurnUsd !== undefined ||
      v.privacyMode !== undefined ||
      v.privacyIgnoredEntityTypes !== undefined ||
      v.privacyProtectLocalProviders !== undefined ||
      v.privacyEmbeddingsPolicy !== undefined ||
      v.privacyConfidentialPersonal !== undefined ||
      v.privacyConfidentialCommercial !== undefined ||
      v.confidentialModel !== undefined ||
      v.orgProviderKeysEnabled !== undefined,
    {
      message: 'At least one field must be provided',
    }
  )
  /**
   * Cost logs must outlive the executions that reference them.
   *
   * `AiWorkflowExecution.totalCostUsd` is a scalar on the execution row, so it
   * survives its `AiCostLog` rows being pruned. Prune the logs first and an
   * operator sees an execution reporting real spend with an empty breakdown
   * beneath it, and no way to tell a retention artefact from a cost-capture
   * bug. See `lib/orchestration/retention.ts`.
   *
   * This catches the whole-form save the settings UI sends. A patch that
   * carries only one of the two is checked against the persisted value in the
   * settings route — the schema can't see the current row from here.
   *
   * Executions kept for ever (`null`) need cost logs kept for ever too.
   */
  .refine(
    (v) =>
      v.costLogRetentionDays === undefined ||
      v.executionRetentionDays === undefined ||
      costLogsOutliveExecutions(v.costLogRetentionDays, v.executionRetentionDays),
    { message: RETENTION_PAIR_MESSAGE, path: ['costLogRetentionDays'] }
  );

// ============================================================================
// Execution Trace — Prisma Json column parsing
// ============================================================================

/**
 * Schema for `AiWorkflowExecution.executionTrace` entries stored as Prisma
 * `Json`. Used in route handlers to safely parse the raw JSON array instead
 * of blind-casting.
 */
// ============================================================================
// TurnEntry — multi-turn step checkpoint shapes
// ============================================================================
// Discriminated by `kind`. Used for the per-step `AiWorkflowRunningStep.turns`
// column (mid-flight) and the trace entry's `turns` field (post-termination).
// The shapes mirror the discriminated union in `types/orchestration.ts`.

/**
 * An Anthropic code execution result (`AnthropicCodeExecutionContent`) as a
 * checkpoint stores it. Checked here because the provider sends it back to
 * Anthropic as it is.
 */
const anthropicCodeExecutionContentSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('bash_code_execution_result'),
    stdout: z.string(),
    stderr: z.string(),
    return_code: z.number().int(),
    content: z.array(
      z.object({ type: z.literal('bash_code_execution_output'), file_id: z.string() })
    ),
  }),
  z.object({ type: z.literal('bash_code_execution_tool_result_error'), error_code: z.string() }),
  z.object({
    type: z.literal('text_editor_code_execution_view_result'),
    content: z.string(),
    file_type: z.enum(['text', 'image', 'pdf']),
    num_lines: z.number().int().nullable(),
    start_line: z.number().int().nullable(),
    total_lines: z.number().int().nullable(),
  }),
  z.object({
    type: z.literal('text_editor_code_execution_create_result'),
    is_file_update: z.boolean(),
  }),
  z.object({
    type: z.literal('text_editor_code_execution_str_replace_result'),
    lines: z.array(z.string()).nullable(),
    new_lines: z.number().int().nullable(),
    new_start: z.number().int().nullable(),
    old_lines: z.number().int().nullable(),
    old_start: z.number().int().nullable(),
  }),
  z.object({
    type: z.literal('text_editor_code_execution_tool_result_error'),
    error_code: z.string(),
    error_message: z.string().nullable(),
  }),
]);

const agentCallTurnContinuingSchema = z.object({
  kind: z.literal('agent_call'),
  phase: z.literal('continuing'),
  index: z.number().int().nonnegative(),
  outerTurn: z.number().int().nonnegative().optional(),
  assistantContent: z.string(),
  toolCall: z.object({
    id: z.string(),
    name: z.string(),
    arguments: z.record(z.string(), z.unknown()),
  }),
  toolResult: z.unknown(),
  // `LlmReasoningBlock[]` — replayed on resume so a thinking Claude model's
  // continuing turn keeps its signed thinking blocks, and a web search or code
  // execution turn keeps what it found or ran, on either provider. No `.catch`: replaying the turn
  // without them makes Anthropic reject every retry, so a malformed value
  // fails the parse, which the resume logs before starting the step fresh.
  reasoning: z
    .array(
      z.discriminatedUnion('type', [
        z.object({ type: z.literal('thinking'), thinking: z.string(), signature: z.string() }),
        z.object({ type: z.literal('redacted_thinking'), data: z.string() }),
        z.object({
          type: z.literal('server_tool_use'),
          id: z.string(),
          name: z.enum(['web_search', 'bash_code_execution', 'text_editor_code_execution']),
          input: z.record(z.string(), z.unknown()),
        }),
        z.object({
          type: z.literal('code_execution_tool_result'),
          tool: z.enum(['bash', 'text_editor']),
          toolUseId: z.string(),
          content: anthropicCodeExecutionContentSchema,
          containerId: z.string(),
          durationMs: z.number().nonnegative(),
          fileNames: z.array(z.string()).optional(),
        }),
        z.object({
          type: z.literal('web_search_tool_result'),
          toolUseId: z.string(),
          results: z.array(
            z.object({
              url: z.string(),
              title: z.string(),
              encryptedContent: z.string(),
              pageAge: z.string().nullable().optional(),
            })
          ),
          errorCode: z.string().optional(),
        }),
        // OpenAI's Responses path keeps nothing on OpenAI's side, so these
        // are what the resumed request continues the turn from.
        z.object({
          type: z.literal('openai_reasoning'),
          id: z.string(),
          encryptedContent: z.string(),
          summary: z.array(z.string()),
        }),
        z.object({
          type: z.literal('openai_web_search_call'),
          id: z.string(),
          status: z.enum(['in_progress', 'searching', 'completed', 'failed', 'incomplete']),
          action: z.record(z.string(), z.unknown()),
        }),
        z.object({
          type: z.literal('openai_code_interpreter_call'),
          id: z.string(),
          status: z.enum(['in_progress', 'interpreting', 'completed', 'incomplete', 'failed']),
          containerId: z.string(),
          code: z.string().nullable(),
          outputs: z.array(
            z.discriminatedUnion('type', [
              z.object({ type: z.literal('logs'), logs: z.string() }),
              z.object({ type: z.literal('image'), url: z.string() }),
            ])
          ),
          durationMs: z.number().nonnegative(),
          fileNames: z.array(z.string()).optional(),
        }),
      ])
    )
    .optional(),
  tokensUsed: z.number().nonnegative(),
  costUsd: z.number().nonnegative(),
  webSearchRequests: z.number().int().nonnegative().optional(),
});

const agentCallTurnTerminalSchema = z.object({
  kind: z.literal('agent_call'),
  phase: z.literal('terminal'),
  index: z.number().int().nonnegative(),
  outerTurn: z.number().int().nonnegative().optional(),
  assistantContent: z.string(),
  tokensUsed: z.number().nonnegative(),
  costUsd: z.number().nonnegative(),
  webSearchRequests: z.number().int().nonnegative().optional(),
});

// `phase` discriminates the two valid runtime states. One-sided entries
// (toolCall without toolResult, etc.) cannot be represented — either both
// fields are present (continuing) or both absent (terminal).
const agentCallTurnSchema = z.discriminatedUnion('phase', [
  agentCallTurnContinuingSchema,
  agentCallTurnTerminalSchema,
]);

const orchestratorTurnSchema = z.object({
  kind: z.literal('orchestrator'),
  round: z.number().int().nonnegative(),
  plannerReasoning: z.string().optional(),
  delegations: z.array(
    z.object({
      agentSlug: z.string(),
      message: z.string(),
      output: z.unknown(),
      tokensUsed: z.number().nonnegative(),
      costUsd: z.number().nonnegative(),
      error: z.string().optional(),
    })
  ),
  plannerTokensUsed: z.number().nonnegative(),
  plannerCostUsd: z.number().nonnegative(),
  finalAnswer: z.string().optional(),
});

const reflectTurnSchema = z.object({
  kind: z.literal('reflect'),
  iteration: z.number().int().nonnegative(),
  draft: z.string(),
  converged: z.boolean(),
  tokensUsed: z.number().nonnegative(),
  costUsd: z.number().nonnegative(),
});

// `agentCallTurnSchema` is itself a discriminatedUnion (on `phase`) so it
// can't be a member of an outer `z.discriminatedUnion('kind', ...)` — Zod
// requires each member to be a single ZodObject. We use `z.union` here and
// rely on `kind` for narrowing in TS; the per-member parse cost is
// negligible for a 3-member union.
export const turnEntrySchema = z.union([
  agentCallTurnSchema,
  orchestratorTurnSchema,
  reflectTurnSchema,
]);

export const turnEntriesSchema = z.array(turnEntrySchema);

/**
 * Shape of the persisted `AiWorkflowExecution.scope` carrier — the shared
 * `capabilityScopeSchema` contract (a flat string→string map mirroring
 * `CapabilityContext.scope`), aliased for workflow call sites. Parsed on the
 * crash-resume path before the value is rethreaded into the rebuilt
 * `ExecutionContext`; a malformed payload is dropped (run continues unscoped)
 * rather than failing the resume.
 */
export const workflowScopeSchema = capabilityScopeSchema;

/**
 * The LLM privacy layer's per-turn or per-step counts (`PrivacySummary`).
 * Read surfaces parse it with `.catch(() => undefined)`, so a malformed one
 * never hides the rest of the row.
 */
export const privacySummarySchema = z.object({
  mode: z.enum(PRIVACY_MODES_BY_STRICTNESS),
  calls: z.number().int().nonnegative(),
  counts: z.record(z.string(), z.number().int().nonnegative()),
  embeddingCalls: z.number().int().nonnegative(),
  embeddingCounts: z.record(z.string(), z.number().int().nonnegative()),
  degraded: z.literal(true).optional(),
  failedAdapters: z.array(z.string()).optional(),
  notApprovedAdapters: z.array(z.string()).optional(),
  refused: z.array(z.string()).optional(),
  unresolved: z.number().int().nonnegative().optional(),
  unreadableAttachments: z.number().int().nonnegative().optional(),
  uncheckedAttachments: z
    .array(z.object({ name: z.string(), mediaType: z.string() }))
    .optional()
    .catch(() => undefined),
  // Any group name: a summary written with a group this build does not know
  // must not fail the parse, which would hide the whole privacy line. The
  // trace shows the groups in SENSITIVITY_GROUPS.
  sensitivity: z.record(z.string(), z.array(z.string())).optional(),
  // Lenient for the same reason: an unknown group or decision must not hide the line.
  confidential: z.record(z.string(), z.array(z.string())).optional(),
});

export const executionTraceEntrySchema = z
  .object({
    stepId: z.string(),
    stepType: z.string(),
    label: z.string(),
    status: z.enum(['completed', 'failed', 'skipped', 'awaiting_approval', 'rejected']),
    output: z.unknown(),
    error: z.string().optional(),
    // Set by the engine when a skipped step opted into `expectedSkip` —
    // i.e. the workflow author marked the skip as part of the happy path.
    expectedSkip: z.boolean().optional(),
    tokensUsed: z.number(),
    costUsd: z.number(),
    startedAt: z.string(),
    completedAt: z.string().optional(),
    durationMs: z.number(),
    // Optional latency / model attribution fields. Added in the trace-viewer
    // work; absent on rows written before that. All optional so historical
    // executions parse cleanly.
    input: z.unknown().optional(),
    model: z.string().optional(),
    provider: z.string().optional(),
    inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    llmDurationMs: z.number().int().nonnegative().optional(),
    // Request envelope from the final LLM turn. Rolled up by
    // `rollupTelemetry()`. Absent on rows written before this field
    // existed and on non-LLM steps. `.catch(() => undefined)` so a
    // malformed snapshot never drops the surrounding entry (mirrors
    // the `turns` / `provenance` defence below).
    requestParams: z
      .object({
        maxTokens: z.number().int().positive().optional(),
        temperature: z.number().optional(),
        responseFormat: z.enum(['json_object', 'json_schema']).optional(),
        toolCount: z.number().int().nonnegative().optional(),
        reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
        stopSequences: z.array(z.string()).optional(),
        topP: z.number().optional(),
        verbosity: z.enum(VERBOSITIES).optional(),
        parallelToolCalls: z.boolean().optional(),
        serviceTier: z.enum(SERVICE_TIERS).optional(),
        providerTools: providerToolsSchema.optional(),
      })
      .optional()
      .catch(() => undefined),
    retries: z
      .array(
        z.object({
          attempt: z.number().int().nonnegative(),
          maxRetries: z.number().int().nonnegative(),
          reason: z.string(),
          targetStepId: z.string(),
          exhausted: z.boolean().optional(),
        })
      )
      .optional(),
    // `.catch(() => undefined)` is backward-compat insurance: PR 3 split
    // AgentCallTurn into a discriminated sub-union (`phase: 'continuing' |
    // 'terminal'`), making `phase` a required field. Pre-PR-3 trace entries
    // wrote `agent_call` turns with no `phase`; without the catch, those
    // entries fail to parse here, get dropped by the resume path's flatMap
    // (orchestration-engine.ts), miss seeding into the `visited` set, and
    // the DAG walker then re-executes already-completed steps. The catch
    // gracefully drops the malformed `turns` field while preserving the
    // surrounding entry — observability of pre-PR turns is lost (they
    // were unparseable anyway), but `visited` is seeded correctly so the
    // step doesn't re-run. Forks running PR 2 in production who deploy
    // PR 3+ rely on this; greenfield deployments never hit it.
    turns: z
      .array(turnEntrySchema)
      .optional()
      .catch(() => undefined),
    // Source attribution lifted by the engine from `output.sources`. Like
    // `turns`, this is best-effort observability — a malformed array on
    // a legacy entry must not fail the parse and drop the row from
    // resume / visited-set seeding. `.catch(() => undefined)` mirrors
    // the `turns` defence above.
    provenance: provenanceItemArraySchema.optional().catch(() => undefined),
    // The privacy layer's counts for the step (§127). Observability only, so
    // a malformed one is dropped rather than failing the entry.
    privacy: privacySummarySchema.optional().catch(() => undefined),
  })
  // Forward-compat: keep unknown fields on the parsed entry so a future
  // engine version that adds a field, persists it, and is then read by
  // older code on the resume path doesn't silently strip the field on
  // re-checkpoint. Default `z.object()` would strip; passthrough preserves.
  .passthrough();

export const executionTraceSchema = z.array(executionTraceEntrySchema).catch((ctx) => {
  logger.warn('Malformed execution trace — returning empty array', {
    issues: ctx.error?.issues?.length ?? 0,
  });
  return [];
});

// ============================================================================
// Executor Config Schemas — step.config validation
// ============================================================================

/** Shared error-strategy fields present on every step config. */
export const stepErrorConfigSchema = z.object({
  errorStrategy: z.enum(['retry', 'fallback', 'skip', 'fail']).optional(),
  retryCount: z.number().int().nonnegative().optional(),
  fallbackStepId: z.string().optional(),
  /** Per-step execution timeout in milliseconds. When exceeded, the step
   *  fails with code 'step_timeout'. The error strategy still applies. */
  timeoutMs: z.number().int().positive().optional(),
  /**
   * Opt-in marker that a `skip` outcome is part of the workflow's normal
   * happy path — e.g. an optional enrichment step whose dependency
   * (allowed-hosts entry, API key) is missing. The engine still records
   * the skip and its reason; the trace UI tones the row down so genuine
   * failures stand out. Only meaningful when `errorStrategy: 'skip'`.
   */
  expectedSkip: z.boolean().optional(),
});

/** Structured output format for LLM calls. */
export const llmResponseFormatSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('json_object') }),
  z.object({
    type: z.literal('json_schema'),
    name: z.string(),
    schema: z.record(z.string(), z.unknown()),
    strict: z.boolean().optional(),
  }),
]);

// Reasoning-effort bucket shared across every LLM-using step config.
// See `lib/orchestration/llm/types.ts` for the per-provider mapping.
// Step configs that already expose `temperature` / `maxTokens` get this
// alongside — same surface area as the agent.reasoningEffort field.
// Honoured by reasoning-capable models; silently dropped by others.
const reasoningEffortConfigSchema = z.enum(REASONING_EFFORTS).nullable().optional();

export const llmCallConfigSchema = stepErrorConfigSchema.extend({
  prompt: z.string().optional(),
  modelOverride: z.string().optional(),
  temperature: z.number().optional(),
  maxTokens: z.number().optional(),
  ...modelParamFields,
  reasoningEffort: reasoningEffortConfigSchema,
  responseFormat: llmResponseFormatSchema.optional(),
});

export const toolCallConfigSchema = stepErrorConfigSchema.extend({
  capabilitySlug: z.string().optional(),
  args: z.record(z.string(), z.unknown()).optional(),
  argsFrom: z.string().max(100).optional(),
});

export const routeConfigSchema = stepErrorConfigSchema.extend({
  classificationPrompt: z.string().optional(),
  routes: z.array(z.object({ label: z.unknown() })).optional(),
  modelOverride: z.string().optional(),
  temperature: z.number().optional(),
  reasoningEffort: reasoningEffortConfigSchema,
});

export const reflectConfigSchema = stepErrorConfigSchema.extend({
  critiquePrompt: z.string().optional(),
  maxIterations: z.number().optional(),
  modelOverride: z.string().optional(),
  temperature: z.number().optional(),
  reasoningEffort: reasoningEffortConfigSchema,
});

export const planConfigSchema = stepErrorConfigSchema.extend({
  objective: z.string().optional(),
  maxSubSteps: z.number().optional(),
  modelOverride: z.string().optional(),
  temperature: z.number().optional(),
  reasoningEffort: reasoningEffortConfigSchema,
});

/** Structured notification channel config for human_approval steps. */
export const notificationChannelSchema = z.union([
  z.string(), // backward compat: 'slack', 'email', etc.
  z.object({
    type: z.string(),
    target: z.string().optional(), // e.g., channel ID, email address
    metadata: z.record(z.string(), z.string()).optional(),
  }),
]);

export const humanApprovalConfigSchema = stepErrorConfigSchema.extend({
  prompt: z.string().optional(),
  timeoutMinutes: z.number().optional(),
  notificationChannel: notificationChannelSchema.optional(),
  /** User IDs who are allowed to approve/reject (in addition to the execution owner). */
  approverUserIds: z.array(z.string().cuid2()).optional(),
  /**
   * Optional declarative schema that drives the structured admin
   * approval UI. When present, the admin sees per-section,
   * per-item accept/reject/modify controls instead of a markdown
   * prompt wall; selections are projected into the request's
   * `approvalPayload`. See `lib/orchestration/review-schema/types.ts`.
   */
  reviewSchema: reviewSchemaSchema.optional(),
});

export const ragRetrieveConfigSchema = stepErrorConfigSchema.extend({
  query: z.string().optional(),
  topK: z.number().optional(),
  similarityThreshold: z.number().optional(),
  filters: z.record(z.string(), z.unknown()).optional(),
});

export const guardConfigSchema = stepErrorConfigSchema
  .extend({
    rules: z.string().optional(),
    mode: z.enum(['llm', 'regex', 'schema']).optional(),
    failAction: z.enum(['block', 'flag']).optional(),
    modelOverride: z.string().optional(),
    temperature: z.number().optional(),
    // Only meaningful in `mode: 'llm'`. Regex / schema modes ignore it.
    reasoningEffort: reasoningEffortConfigSchema,
    // Schema-mode fields. Both optional at the schema layer — the
    // authoritative "schema mode requires schemaName" check lives in the
    // executor so the operator sees a typed `missing_schema_name`
    // ExecutorError in the trace rather than a generic ZodError. (A
    // form-side check at save time is a separate improvement.)
    schemaName: z.string().min(1).max(100).optional(),
    // Single-input mode: when set, schema mode validates
    // `ctx.stepOutputs[inputStepId]`. When both this and
    // `inputStepIds` are absent, schema mode falls back to
    // validating `ctx.inputData` (matches regex-mode default).
    inputStepId: z.string().min(1).max(100).optional(),
    // Compound-input mode: when set, schema mode validates a record
    // `{ [stepId]: ctx.stepOutputs[stepId] }` against the named
    // schema. Useful when one guard needs to validate the combined
    // output of several upstream parallel branches (e.g. the audit
    // workflow's three producer steps — `analyse_chat`,
    // `analyse_embedding`, `discover_new_models`). Mutually
    // exclusive with `inputStepId`.
    inputStepIds: z.array(z.string().min(1).max(100)).max(20).optional(),
  })
  .refine((cfg) => !(cfg.inputStepId && cfg.inputStepIds), {
    message: '`inputStepId` and `inputStepIds` are mutually exclusive — pick one.',
    path: ['inputStepIds'],
  });

export const evaluateConfigSchema = stepErrorConfigSchema.extend({
  rubric: z.string().optional(),
  scaleMin: z.number().optional(),
  scaleMax: z.number().optional(),
  threshold: z.number().optional(),
  modelOverride: z.string().optional(),
  temperature: z.number().optional(),
  reasoningEffort: reasoningEffortConfigSchema,
});

/**
 * `judge_call` — drive an evaluation judge agent inline as a workflow
 * step. Reuses the Phase 1.5 judge-agent machinery
 * (`drainStreamChat` + JSON-envelope parser) so workflows can score
 * intermediate outputs and route on the verdict.
 */
export const judgeCallConfigSchema = stepErrorConfigSchema.extend({
  judgeAgentSlug: z.string().min(1, 'judgeAgentSlug is required'),
  question: z.string().min(1, 'question is required'),
  answer: z.string().min(1, 'answer is required'),
  expectedOutput: z.string().optional(),
  subjectBrandVoice: z.string().optional(),
  threshold: z.number().optional(),
});

/**
 * `supervisor` — independent post-hoc audit of the execution.
 *
 * Reads the full execution trace (compacted projection) and emits a
 * calibrated verdict with evidence-cited weaknesses. Anti-optimism
 * mechanics live in the executor: forced structured citations,
 * post-hoc citation validator, `minWeaknesses` floor, independent
 * judge model, low temperature. See
 * `lib/orchestration/engine/executors/supervisor.ts`.
 */
export const supervisorConfigSchema = stepErrorConfigSchema
  .extend({
    /** Rubric of what "doing its job" means for this workflow. */
    assessmentCriteria: z.string().min(1),
    /** Explicit failure modes to look for. Defaults baked into the prompt. */
    redTeamPrompts: z.array(z.string()).optional(),
    /**
     * When true (default), every claim must carry `evidenceStepId` +
     * `evidenceQuote` matching the cited step's output. Stripped citations
     * downgrade the verdict. Turning this off disables the citation
     * validator — only do that if you accept unsourced verdicts.
     */
    requireEvidenceCitations: z.boolean().optional(),
    /**
     * Minimum number of entries the supervisor's `weaknesses[]` array
     * must contain. If the supervisor genuinely finds none, it must
     * declare "no defects found AND I verified the following steps:" with
     * an explicit stepId list.
     */
    minWeaknesses: z.number().int().nonnegative().optional(),
    /**
     * When true (default), `modelOverride` falls through to the shared
     * `JUDGE_MODEL` (see `@/lib/orchestration/evaluations/judge-model`).
     * `modelOverride` set on this step beats the judge env var.
     */
    useJudgeModel: z.boolean().optional(),
    modelOverride: z.string().optional(),
    temperature: z.number().optional(),
    reasoningEffort: reasoningEffortConfigSchema,
    /**
     * Opt-in to making a `fail` verdict terminate the workflow.
     *
     * **Trap to avoid:** when combined with `errorStrategy: 'skip'` on the
     * same step, a `fail` verdict throws `ExecutorError` but the engine's
     * skip strategy catches it and the workflow continues as if nothing
     * happened — the verdict is silently absorbed. If you set
     * `failOnVerdict: 'fail'`, the step's `errorStrategy` should be
     * `'fail'` (default), `'retry'`, or `'fallback'` — never `'skip'`.
     */
    failOnVerdict: z.enum(['never', 'fail']).optional(),
    /**
     * Output-truncation strategy for the trace projection.
     *  - `'auto'` (default): head + middle + tail samples for outputs > 4KB
     *  - `'all'`: no truncation (author accepts the token bill)
     *  - `'terminal-only'`: full output for the most recent step; 1KB head for earlier steps
     */
    includeStepOutputs: z.enum(['auto', 'all', 'terminal-only']).optional(),
    /**
     * Pre-checked state of the "Run supervisor" checkbox on the run dialog.
     * Independent of whether the executor itself opts to run — see
     * `respectRuntimeOptOut`.
     */
    defaultEnabled: z.boolean().optional(),
    /**
     * When true (default), `inputData.__runSupervisor === false` causes the
     * step to short-circuit with `expectedSkip: true`. Set to false on a
     * step that should always run regardless of the trigger payload.
     */
    respectRuntimeOptOut: z.boolean().optional(),
  })
  .refine(
    // Structural rejection of the silent-swallow trap. When
    // `failOnVerdict: 'fail'` throws ExecutorError, the engine's
    // `errorStrategy: 'skip'` would catch it and continue as if nothing
    // happened — the verdict is silently absorbed. Refuse the combination
    // at validation time so a workflow author can't accidentally author it.
    (cfg) => !(cfg.failOnVerdict === 'fail' && cfg.errorStrategy === 'skip'),
    {
      message:
        "supervisor: failOnVerdict='fail' is incompatible with errorStrategy='skip' — the engine would silently absorb fail verdicts. Use errorStrategy='fail' (terminate), 'fallback' (route to rollback), or set failOnVerdict='never' (advisory).",
      path: ['failOnVerdict'],
    }
  );

// ─── Supervisor report (persisted JSON) ─────────────────────────────────────
//
// Two schemas for the `AiWorkflowExecution.supervisorReport` column —
// both used by code that reads the column back from Prisma. The cast-
// without-validation pattern was caught in PR #195 review; promoting
// these schemas to `lib/validations/orchestration.ts` lets every read
// site validate identically.

const supervisorVerdictEnum = z.enum(['pass', 'concerns', 'fail', 'inconclusive']);
const supervisorSeverityEnum = z.enum(['low', 'medium', 'high']);
const supervisorConfidenceEnum = z.enum(['low', 'medium', 'high']);
const supervisorTriggeredByEnum = z.enum(['in_workflow', 'retroactive']);

const supervisorStrengthSchema = z.object({
  claim: z.string(),
  evidenceStepId: z.string(),
  evidenceQuote: z.string(),
});

const supervisorWeaknessSchema = z.object({
  severity: supervisorSeverityEnum,
  claim: z.string(),
  evidenceStepId: z.string().nullable(),
  evidenceQuote: z.string().nullable(),
  recommendation: z.string(),
});

const supervisorAnomalySchema = z.object({
  stepId: z.string(),
  observation: z.string(),
});

const supervisorInvalidCitationSchema = z.object({
  location: z.enum(['strength', 'weakness']),
  index: z.number(),
  reason: z.enum(['unknown_step_id', 'quote_not_found']),
  evidenceStepId: z.string(),
  evidenceQuote: z.string(),
});

/** A single entry in `supervisorReport.previousVerdicts[]`. */
export const supervisorPreviousVerdictSchema = z.object({
  verdict: supervisorVerdictEnum,
  score: z.number().nullable(),
  reviewedAt: z.string(),
  triggeredBy: supervisorTriggeredByEnum,
});

/**
 * Strict schema for a SupervisorReport JSON read back from
 * `AiWorkflowExecution.supervisorReport`. Mirrors the `SupervisorReport`
 * TypeScript interface in `types/orchestration.ts`. Used by the
 * Markdown renderer, the UI panel, and any other read site that needs
 * the full report shape.
 *
 * Callers MUST use `safeParse` and degrade gracefully on failure — a
 * partial / legacy / hand-edited row should not crash the consumer.
 * The Markdown renderer skips the supervisor block, the UI panel
 * returns null, etc.
 */
export const supervisorReportSchema = z.object({
  verdict: supervisorVerdictEnum,
  score: z.number(),
  summary: z.string(),
  strengths: z.array(supervisorStrengthSchema),
  weaknesses: z.array(supervisorWeaknessSchema),
  anomalies: z.array(supervisorAnomalySchema),
  unverifiedAreas: z.array(z.string()),
  confidence: supervisorConfidenceEnum,
  invalidCitations: z.array(supervisorInvalidCitationSchema).optional(),
  previousVerdicts: z.array(supervisorPreviousVerdictSchema).optional(),
  triggeredBy: supervisorTriggeredByEnum.optional(),
  parseFailure: z
    .object({
      rawResponse: z.string(),
      reason: z.string(),
    })
    .optional(),
});

/**
 * Lenient schema used by the retroactive `review/route.ts` endpoint to
 * lift the prior verdict into `previousVerdicts[]` on rerun. Older
 * rows may have a non-numeric `score` or be missing optional fields;
 * we only need a valid `verdict` to archive the prior entry, so
 * everything else is optional and `score` is unknown (the call site
 * does its own `typeof === 'number'` guard).
 */
export const priorSupervisorReportSchema = z.object({
  verdict: supervisorVerdictEnum,
  score: z.unknown().optional(),
  triggeredBy: supervisorTriggeredByEnum.optional(),
  previousVerdicts: z.array(supervisorPreviousVerdictSchema).optional(),
});

export type SupervisorReportParsed = z.infer<typeof supervisorReportSchema>;

/**
 * `report` — deterministic human-readable Markdown render of the trace.
 *
 * No LLM. Reads the trace and emits a structured Markdown document
 * suitable for inclusion in a notification email or for download. The
 * companion download endpoint (`GET /executions/:id/report.md`) uses
 * the same renderer over the persisted execution row.
 */
export const reportConfigSchema = stepErrorConfigSchema.extend({
  /** Reserved for future formats; only 'markdown' is supported today. */
  format: z.literal('markdown').optional(),
  includeStepOutputs: z.enum(['auto', 'all', 'terminal-only']).optional(),
  /** Pre-checked state of the "Generate execution report" run-dialog checkbox. */
  defaultEnabled: z.boolean().optional(),
  /** When true (default), `inputData.__generateReport === false` skips the step. */
  respectRuntimeOptOut: z.boolean().optional(),
});

/** Response transformation config for external-call steps. */
export const responseTransformSchema = z.object({
  /** Transformation type. `jmespath` for structured extraction. `template` for string templates. */
  type: z.enum(['jmespath', 'template']),
  /** JMESPath expression or Handlebars-style template string. */
  expression: z.string().min(1).max(2000),
});

/**
 * Multipart/form-data config shape for the workflow `external_call`
 * step. Mirrors the canonical multipart input but takes string
 * templates rather than already-resolved values: each `data` and
 * field value is run through `interpolatePrompt` against the
 * execution context (so a previous step's `body.data` base64 can
 * flow in via `{{steps.render.body.data}}`).
 *
 * Validation here is just structural — actual base64 + size enforcement
 * happens in `buildMultipartBody` after interpolation.
 */
const externalCallMultipartShape = z.object({
  files: z
    .array(
      z.object({
        name: z.string().min(1).max(128),
        filename: z.string().min(1).max(255).optional(),
        contentType: z.string().min(1).max(127),
        /** Template string that interpolates to base64 bytes at execution time. */
        data: z.string().min(1),
      })
    )
    .min(1)
    .max(16),
  fields: z.record(z.string(), z.string()).optional(),
});

export const externalCallConfigSchema = stepErrorConfigSchema
  .extend({
    url: z.string().optional(),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    bodyTemplate: z.string().optional(),
    /**
     * Multipart/form-data body — mutually exclusive with `bodyTemplate`.
     * The `data` and field values are templates interpolated against
     * the workflow execution context before the multipart body is
     * built. HMAC auth is rejected at execute time when paired with a
     * multipart body (see `multipart_hmac_unsupported`).
     */
    multipart: externalCallMultipartShape.optional(),
    timeoutMs: z.number().optional(),
    authType: z.enum(['none', 'bearer', 'api-key', 'query-param', 'basic', 'hmac']).optional(),
    authSecret: z.string().optional(),
    /** Name of the query parameter when authType is 'query-param' (default: 'api_key'). */
    authQueryParam: z.string().optional(),
    /** Header name when authType is 'api-key' (default: 'X-API-Key'). For vendors with non-standard names, e.g. Postmark's 'X-Postmark-Server-Token'. */
    apiKeyHeaderName: z.string().optional(),
    /** Header name for the HMAC signature when authType is 'hmac' (default: 'X-Signature'). */
    hmacHeaderName: z.string().optional(),
    /** Digest algorithm when authType is 'hmac' (default: 'sha256'). */
    hmacAlgorithm: z.enum(['sha256', 'sha512']).optional(),
    /** Template for the signed string when authType is 'hmac'. Tokens: `{method}`, `{path}`, `{body}`. Default: `{method}\n{path}\n{body}`. */
    hmacBodyTemplate: z.string().optional(),
    /** Idempotency key. `'auto'` generates a UUID; any other string is used verbatim. Omit to skip the header. */
    idempotencyKey: z.string().optional(),
    /** Header name for the idempotency key (default: 'Idempotency-Key'). */
    idempotencyKeyHeader: z.string().optional(),
    /** Max response body size in bytes (default: 1 048 576 = 1 MB). */
    maxResponseBytes: z.number().int().positive().optional(),
    /** Optional transformation to apply to the response body before returning step output. */
    responseTransform: responseTransformSchema.optional(),
  })
  .refine((cfg) => !(cfg.bodyTemplate !== undefined && cfg.multipart !== undefined), {
    message:
      '`bodyTemplate` and `multipart` are mutually exclusive — supply one or the other, not both',
    path: ['multipart'],
  })
  .refine(
    (cfg) => !(cfg.multipart !== undefined && (cfg.method === 'GET' || cfg.method === 'DELETE')),
    {
      message: '`multipart` cannot be used with GET or DELETE methods (no body permitted)',
      path: ['multipart'],
    }
  );

// ---------- Chat turn ───────────────────────────────────────────────────
//
// The conversational analog of `llm_call`. Loads prior `AiMessage` rows
// from the named conversation, builds a [system + history + user]
// messages array, calls the agent's provider, optionally persists the
// new user + assistant turns back so the next call inherits them.
//
// Fills the gap between `llm_call` (single-shot, no history) and
// `agent_call` (multi-turn within ONE invocation, but no cross-run
// memory). Used by inbound-trigger workflows where each fired
// `AiWorkflowExecution` must see what the user said in earlier turns.
//
// v1 scope: no tool calls. Operators who need them chain a
// `tool_call` step after, or use `agent_call`. Adding tools is
// additive when the use case lands.
export const chatTurnConfigSchema = stepErrorConfigSchema.extend({
  /** Which agent's system prompt + provider + model to use. */
  agentSlug: z.string().min(1),
  /**
   * Conversation to load history from. Template-interpolated, so
   * `{{trigger.conversationId}}` works for inbound-trigger workflows.
   * Required — there's no "anonymous" chat-turn.
   */
  conversationId: z.string().min(1),
  /**
   * New user message for this turn. Template-interpolated, so
   * `{{trigger.text}}` works.
   */
  message: z.string().min(1),
  /** How many prior `AiMessage` rows to load (oldest-first). Default 20. */
  historyLimit: z.number().int().min(0).max(100).optional(),
  /**
   * Whether to write the new user + assistant messages back to
   * `AiMessage` so future runs see them. Default true. Set false for
   * "preview" or "what-if" turns that shouldn't pollute the
   * conversation log.
   */
  persistMessages: z.boolean().optional(),
  /** Per-call reasoning-effort override (beats the agent's default). */
  reasoningEffort: reasoningEffortConfigSchema,
  modelOverride: z.string().optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(1).max(100000).optional(),
});

export const agentCallConfigSchema = stepErrorConfigSchema.extend({
  agentSlug: z.string().optional(),
  message: z.string().optional(),
  maxToolIterations: z.number().int().min(0).max(20).optional(),
  /** 'single-turn' (default) — one prompt/response. 'multi-turn' — back-and-forth with maxTurns. */
  mode: z.enum(['single-turn', 'multi-turn']).optional(),
  /** Max conversation turns in multi-turn mode (default 3, max 10). */
  maxTurns: z.number().int().min(1).max(10).optional(),
  /**
   * Per-call reasoning-effort override. When set, this beats
   * `AiAgent.reasoningEffort` for THIS step only. Leave null to inherit
   * the agent's configured value. Use case: the agent is "auto" by
   * default but this particular workflow step needs to think harder.
   */
  reasoningEffort: reasoningEffortConfigSchema,
});

// ---------- Orchestrator ─────────────────────────────────────────────────

export const orchestratorConfigSchema = stepErrorConfigSchema.extend({
  /** System instructions for the planner LLM that coordinates agents. */
  plannerPrompt: z.string().min(1).max(10000),
  /** Agent slugs the planner can delegate to. */
  availableAgentSlugs: z.array(z.string().min(1)).min(1).max(50),
  /** 'auto' — planner picks agents per round. 'all' — fan out to every listed agent. */
  selectionMode: z.enum(['auto', 'all']).default('auto'),
  /** Maximum plan→delegate→replan cycles. */
  maxRounds: z.number().int().min(1).max(10).default(3),
  /** Maximum agent calls per round. */
  maxDelegationsPerRound: z.number().int().min(1).max(20).default(5),
  /** Override the default model for the planner LLM. */
  modelOverride: z.string().optional(),
  /** Temperature for the planner LLM (lower = more deterministic). */
  temperature: z.number().min(0).max(2).default(0.3),
  /**
   * Reasoning effort for the PLANNER only. Delegated agents use their
   * own `AiAgent.reasoningEffort` setting. Use case: "make the planner
   * think harder about which agents to call without affecting the
   * delegations themselves".
   */
  reasoningEffort: reasoningEffortConfigSchema,
  /** Hard timeout for the entire orchestration step (ms). */
  timeoutMs: z.number().int().min(5000).max(600000).default(120000),
  /** Optional sub-budget for this orchestrator step (USD). */
  budgetLimitUsd: z.number().min(0).optional(),
});

/** Schema for validating the planner LLM's structured JSON response. */
export const orchestratorPlannerResponseSchema = z.object({
  /** Agent delegations the planner wants to make this round. */
  delegations: z.array(
    z.object({
      agentSlug: z.string(),
      message: z.string(),
    })
  ),
  /** If present, the planner is done — this is the synthesized answer. */
  finalAnswer: z.string().optional(),
  /** Optional reasoning the planner provides about its decisions. */
  reasoning: z.string().optional(),
});

// ---------- Chain / Parallel / Notification ──────────────────────────────

export const chainConfigSchema = stepErrorConfigSchema.extend({
  /** Human-readable description of what the chain does. */
  description: z.string().optional(),
  /** Sub-steps are structural metadata; the engine walks DAG edges. */
  steps: z.array(z.unknown()).optional(),
});

export const parallelConfigSchema = stepErrorConfigSchema.extend({
  /** Branches are structural metadata; the engine fans out via DAG edges. */
  branches: z.array(z.unknown()).optional(),
  /** Timeout for waiting on all branches (ms). */
  timeoutMs: z.number().int().positive().optional(),
  /** Strategy for slow branches: 'wait-all' or 'first-success'. */
  stragglerStrategy: z.enum(['wait-all', 'first-success']).optional(),
});

/**
 * A `send_notification` email recipient. Either a literal address (validated
 * as an email when the step config is parsed at execution start — unchanged
 * behaviour) or a template containing `{{…}}` whose resolved value is validated
 * at runtime by the executor. This lets a per-user scheduled workflow template the recipient
 * (`to: '{{input.userEmail}}'`) while still catching a mistyped literal
 * (e.g. `simon@`) early. Shared with the executor's runtime schema so the
 * two can't drift. See `lib/orchestration/engine/executors/notification.ts`.
 */
const RECIPIENT_TEMPLATE_TOKEN = /\{\{/;
const notificationRecipientSchema = z
  .string()
  .min(1)
  .refine(
    (value) => RECIPIENT_TEMPLATE_TOKEN.test(value) || z.string().email().safeParse(value).success,
    { message: 'must be a valid email address or a template (e.g. {{input.userEmail}})' }
  );

/** `to` accepts a single recipient or a non-empty list of them. */
export const notificationToSchema = z.union([
  notificationRecipientSchema,
  z.array(notificationRecipientSchema).min(1),
]);

export const sendNotificationConfigSchema = z.discriminatedUnion('channel', [
  stepErrorConfigSchema.extend({
    channel: z.literal('email'),
    to: notificationToSchema,
    subject: z.string().min(1).max(200),
    bodyTemplate: z.string().min(1).max(10_000),
    // Opt-in: 'failed' tells the engine to finalise the workflow as
    // FAILED with the interpolated bodyTemplate as the visible reason
    // after the notification has been sent (or skipped per
    // errorStrategy). Use on fail-branch tail steps so the execution
    // row's status matches what actually happened. See
    // `lib/orchestration/engine/executors/notification.ts` for details.
    terminalStatus: z.enum(['completed', 'failed']).optional(),
  }),
  stepErrorConfigSchema.extend({
    channel: z.literal('webhook'),
    webhookUrl: z.string().url(),
    bodyTemplate: z.string().min(1).max(10_000),
    terminalStatus: z.enum(['completed', 'failed']).optional(),
  }),
]);

// ---------- Workflow Schedule ─────────────────────────────────────────────

export const createScheduleSchema = z.object({
  name: z.string().min(1).max(200),
  cronExpression: z.string().min(1).max(100),
  inputTemplate: z.record(z.string(), z.unknown()).optional(),
  isEnabled: z.boolean().optional(),
  // Static scope carrier stamped onto every run this schedule fires.
  scope: capabilityScopeSchema.optional(),
});

export const updateScheduleSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  cronExpression: z.string().min(1).max(100).optional(),
  inputTemplate: z.record(z.string(), z.unknown()).optional(),
  isEnabled: z.boolean().optional(),
  // `null` clears the scope (unscoped); omit to leave unchanged.
  scope: capabilityScopeSchema.nullable().optional(),
});

// ---------- Analytics Query ─────────────────────────────────────────────────

/** Shared date-range + agent filter for analytics endpoints */
export const analyticsQuerySchema = z.object({
  /** YYYY-MM-DD date string — start of range (inclusive). Defaults to 30 days ago. */
  from: z.string().date().optional(),
  /** YYYY-MM-DD date string — end of range (inclusive). Defaults to today. */
  to: z.string().date().optional(),
  /** Filter to a specific agent by ID. */
  agentId: cuidSchema.optional(),
  /** Max results to return (default 20, max 100). */
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

// ---------- Message Rating ──────────────────────────────────────────────────

/** Thumbs up/down rating for assistant messages */
export const rateMessageSchema = z.object({
  rating: z.union([z.literal(1), z.literal(-1)]),
});

// ---------- Agent Invite Tokens ----------

/** Create an invite token for an invite_only agent */
export const createInviteTokenSchema = z.object({
  label: z.string().min(1, 'Label must not be empty').max(200).optional(),
  maxUses: z.number().int().min(1).max(1_000_000).optional(),
  expiresAt: z.string().datetime().optional(),
});

// ---------- API Keys ----------

/**
 * Create a new API key.
 *
 * Scopes validate against `listValidApiKeyScopes()` rather than a literal
 * `z.enum`, so a scope a fork declared in `lib/app/api-key-scopes.ts` is
 * mintable (#542). The list comes from `lib/auth/api-key-scopes.ts`, which is
 * deliberately Prisma-free — this module is imported by `'use client'` admin
 * forms, and `lib/auth/api-keys.ts` is not client-safe.
 */
export const createApiKeySchema = z.object({
  name: z.string().min(1, 'Name is required').max(200),
  scopes: z
    .array(z.string())
    .min(1, 'At least one scope is required')
    .refine(validateScopes, {
      message: `Unknown scope. Valid scopes: ${listValidApiKeyScopes().join(', ')}`,
    })
    .default(['chat']),
  expiresAt: z.string().datetime().optional(),
});

// ---------- Message Metadata (Prisma JSON rehydration) ----------

/** Citation shape stored on assistant message metadata. */
export const citationSchema = z.object({
  marker: z.number().int().positive(),
  chunkId: z.string(),
  documentId: z.string(),
  documentName: z.string().nullable(),
  /**
   * Document content hash at the moment the citation was produced.
   * Lets an auditor detect a silent re-ingestion of the same documentId.
   * Null on legacy citations (pre-snapshot).
   */
  contentHash: z.string().nullable(),
  /** Monotonic document version; null until item 31 lands. */
  documentVersion: z.number().int().nullable(),
  section: z.string().nullable(),
  patternNumber: z.number().int().nullable(),
  patternName: z.string().nullable(),
  excerpt: z.string(),
  similarity: z.number(),
  vectorScore: z.number().optional(),
  keywordScore: z.number().optional(),
  finalScore: z.number().optional(),
});

/**
 * Pending-approval marker carried on `MessageMetadata.pendingApproval`
 * and on the `approval_required` ChatEvent. Tokens are HMAC strings
 * (see `lib/orchestration/approval-tokens.ts`); the chat surface
 * builds the final URL at POST time using its channel sub-route.
 *
 * Validate on read-back from `AiMessage.metadata` so a tampered or
 * stale row can't crash the rendering path. Treat `prompt` as plain
 * text only — it originates from a workflow step config and must
 * never be rendered with `dangerouslySetInnerHTML`.
 */
export const pendingApprovalSchema = z.object({
  executionId: z.string().min(1).max(120),
  stepId: z.string().min(1).max(120),
  prompt: z.string().min(1).max(5000),
  expiresAt: z.string().datetime(),
  approveToken: z.string().min(1).max(2048),
  rejectToken: z.string().min(1).max(2048),
});

/**
 * Per-capability dispatch diagnostic, persisted on an assistant message
 * as `MessageProvenance.capabilityCalls[]`. Mirrors the `ToolCallTrace`
 * TypeScript type in `types/orchestration.ts`. Bounds (`slug` length,
 * `errorCode` length, `resultPreview` length) are deliberately tight so
 * the persisted JSON column stays well below the configured row-size
 * budget even after a many-tool turn.
 *
 * Always populated for assistant messages that fired at least one
 * capability — no `includeTrace` gate; audit substrate is not an
 * admin-only debug toggle.
 */
/**
 * Most tool-call traces a message's provenance keeps. The writer fits a
 * turn's list to it (`fitToolCallTraces`): a longer one fails this schema on
 * read, and the message's whole provenance is lost.
 */
export const MAX_PROVENANCE_CAPABILITY_CALLS = 64;

export const toolCallTraceSchema = z.object({
  slug: z.string().min(1).max(120),
  arguments: z.unknown(),
  latencyMs: z.number().nonnegative(),
  costUsd: z.number().nonnegative().optional(),
  success: z.boolean(),
  errorCode: z.string().min(1).max(120).optional(),
  resultPreview: z.string().max(2000).optional(),
});

/**
 * Per-message provenance bundle, persisted in `AiMessage.provenance`
 * (JSONB). Mirrors the {@link MessageProvenance} TypeScript shape in
 * `types/orchestration.ts`. Validate on read-back at API boundaries so
 * a tampered or malformed row can't crash the rendering or audit path.
 *
 * The provenance scalars (`agentVersionId`, `workflowExecutionId`,
 * `workflowVersionId`, `modelId`, `providerSlug`) are first-class
 * columns on `AiMessage`, not part of this bundle.
 */
export const messageProvenanceSchema = z.object({
  citations: z.array(citationSchema).max(64).optional(),
  workflowSources: z
    .array(
      z.object({
        source: z.enum([
          'training_knowledge',
          'web_search',
          'knowledge_base',
          'prior_step',
          'external_call',
          'user_input',
        ]),
        confidence: z.enum(['high', 'medium', 'low']),
        reference: z.string().min(1).max(1024).optional(),
        snippet: z.string().min(1).max(400).optional(),
        stepId: z.string().min(1).max(64).optional(),
        note: z.string().min(1).max(400).optional(),
      })
    )
    .max(64)
    .optional(),
  capabilityCalls: z.array(toolCallTraceSchema).max(MAX_PROVENANCE_CAPABILITY_CALLS).optional(),
});

export const messageMetadataSchema = z.object({
  tokenUsage: z
    .object({
      inputTokens: z.number().optional(),
      outputTokens: z.number().optional(),
      totalTokens: z.number().optional(),
    })
    .optional(),
  latencyMs: z.number().optional(),
  costUsd: z.number().optional(),
  pendingApproval: pendingApprovalSchema.optional(),
  reasoningSummary: z.string().optional(),
  privacy: privacySummarySchema.optional().catch(() => undefined),
});

// ============================================================================
// Inferred Types
// ============================================================================

export type CreateAgentInput = z.infer<typeof createAgentSchema>;
export type UpdateAgentInput = z.infer<typeof updateAgentSchema>;
export type CloneAgentBody = z.infer<typeof cloneAgentBodySchema>;
export type ListAgentsQuery = z.infer<typeof listAgentsQuerySchema>;
export type SystemInstructionsHistoryEntry = z.infer<typeof systemInstructionsHistoryEntrySchema>;
export type InstructionsRevertInput = z.infer<typeof instructionsRevertSchema>;
export type CreateCapabilityInput = z.infer<typeof createCapabilitySchema>;
export type UpdateCapabilityInput = z.infer<typeof updateCapabilitySchema>;
export type ListCapabilitiesQuery = z.infer<typeof listCapabilitiesQuerySchema>;
export type AttachAgentCapabilityInput = z.infer<typeof attachAgentCapabilitySchema>;
export type UpdateAgentCapabilityInput = z.infer<typeof updateAgentCapabilitySchema>;
export type ExportAgentsInput = z.infer<typeof exportAgentsSchema>;
export type AgentBundle = z.infer<typeof agentBundleSchema>;
export type ImportAgentsInput = z.infer<typeof importAgentsSchema>;
export type WorkflowVersionSnapshot = z.infer<typeof workflowVersionSnapshotSchema>;
export type PublishWorkflowInput = z.infer<typeof publishWorkflowSchema>;
export type RollbackWorkflowInput = z.infer<typeof rollbackWorkflowSchema>;
export type CreateWorkflowInput = z.infer<typeof createWorkflowSchema>;
export type UpdateWorkflowInput = z.infer<typeof updateWorkflowSchema>;
export type ChatMessageInput = z.infer<typeof chatMessageSchema>;
export type AnalyticsQuery = z.infer<typeof analyticsQuerySchema>;
export type WorkflowExecutionInput = z.infer<typeof workflowExecutionSchema>;
export type EvaluationSessionInput = z.infer<typeof evaluationSessionSchema>;
export type KnowledgeSearchInput = z.infer<typeof knowledgeSearchSchema>;
/** Supported document formats and their MIME types. */
export const SUPPORTED_DOCUMENT_FORMATS = {
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.epub': 'application/epub+zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pdf': 'application/pdf',
} as const;

/** Max document size: 50 MB. */
export const MAX_DOCUMENT_SIZE_BYTES = 50 * 1024 * 1024;

/**
 * Confirm a previewed document for chunking + embedding.
 * Used after the preview step for PDF uploads.
 */
export const confirmDocumentPreviewSchema = z.object({
  /** The document ID created during the preview step. */
  documentId: cuidSchema,
  /** Optionally supply edited/corrected text to replace the parsed content. */
  correctedContent: z.string().max(5_000_000, 'Content must be less than 5 MB').optional(),
});

export type ConfirmDocumentPreviewInput = z.infer<typeof confirmDocumentPreviewSchema>;
export type DocumentUploadInput = z.infer<typeof documentUploadSchema>;
export type CostQueryInput = z.infer<typeof costQuerySchema>;
export type ProviderConfigInput = z.infer<typeof providerConfigSchema>;
export type UpdateProviderConfigInput = z.infer<typeof updateProviderConfigSchema>;
export type ListProvidersQuery = z.infer<typeof listProvidersQuerySchema>;
export type AgentProfileFormInput = z.infer<typeof agentProfileFormSchema>;
export type UpdateAgentProfileInput = z.infer<typeof updateAgentProfileSchema>;
export type ListAgentProfilesQuery = z.infer<typeof listAgentProfilesQuerySchema>;
export type ListWorkflowsQuery = z.infer<typeof listWorkflowsQuerySchema>;
export type ListExecutionsQuery = z.infer<typeof listExecutionsQuerySchema>;
export type ExecuteWorkflowBodyInput = z.infer<typeof executeWorkflowBodySchema>;
export type ApproveExecutionBodyInput = z.infer<typeof approveExecutionBodySchema>;
export type RejectExecutionBodyInput = z.infer<typeof rejectExecutionBodySchema>;
export type ResumeExecutionQueryInput = z.infer<typeof resumeExecutionQuerySchema>;
export type ChatStreamRequestInput = z.infer<typeof chatStreamRequestSchema>;
export type ListConversationsQuery = z.infer<typeof listConversationsQuerySchema>;
export type UpdateConversationInput = z.infer<typeof updateConversationSchema>;
export type ConversationExportQuery = z.infer<typeof conversationExportQuerySchema>;
export type ClearConversationsBodyInput = z.infer<typeof clearConversationsBodySchema>;
export type ListDocumentsQuery = z.infer<typeof listDocumentsQuerySchema>;
export type GetPatternParamInput = z.infer<typeof getPatternParamSchema>;
export type CostBreakdownQuery = z.infer<typeof costBreakdownQuerySchema>;
export type ListEvaluationsQuery = z.infer<typeof listEvaluationsQuerySchema>;
export type CreateEvaluationInput = z.infer<typeof createEvaluationSchema>;
export type UpdateEvaluationInput = z.infer<typeof updateEvaluationSchema>;
export type EvaluationLogsQuery = z.infer<typeof evaluationLogsQuerySchema>;
export type CompleteEvaluationBodyInput = z.infer<typeof completeEvaluationBodySchema>;
export type RescoreEvaluationBodyInput = z.infer<typeof rescoreEvaluationBodySchema>;
export type UpdateOrchestrationSettingsInput = z.infer<typeof updateOrchestrationSettingsSchema>;

// ---------------------------------------------------------------------------
// Consumer chat (non-admin) schemas
// ---------------------------------------------------------------------------

/**
 * Bounded variant of the shared `scope` carrier (`capabilityScopeSchema`) for
 * the PUBLIC consumer chat route. Same runtime shape — `Record<string, string>`
 * threaded verbatim into `CapabilityContext.scope` — but this value arrives on
 * an untrusted end-user request, so unlike the admin/persisted carrier it is
 * bounded: at most 32 entries, keys ≤ 100 chars, values ≤ 500 chars. Keeps an
 * unbounded map out of a public body while accepting any realistic scope
 * (a handful of dimensions such as `{ module, role }`).
 */
const consumerScopeSchema = z
  .record(z.string().max(100), z.string().max(500))
  .refine((map) => Object.keys(map).length <= 32, {
    message: 'scope may contain at most 32 entries',
  });

/**
 * Consumer chat request schema (POST /api/v1/chat/stream).
 * Simpler than admin — no contextType/contextId/entityContext.
 */
export const consumerChatRequestSchema = z.object({
  message: z
    .string()
    .trim()
    .min(1, 'Message is required')
    .max(50000, 'Message must be less than 50000 characters'),

  agentSlug: slugSchema,

  conversationId: cuidSchema.optional(),

  /** Invite token for accessing invite_only agents */
  inviteToken: z.string().optional(),

  /** File attachments (images, documents) — max 10 per message, ~25 MB combined. */
  attachments: chatAttachmentsArraySchema.optional(),

  /**
   * Optional opaque scope carrier (see `CapabilityContext.scope`), threaded
   * verbatim into every capability dispatch for this turn. Core names no keys
   * and no built-in reads it, so it is inert in vanilla Sunrise; a fork uses it
   * to surface-scope a conversation (e.g. `{ module, role }`) without having to
   * shadow this route.
   *
   * SECURITY: this arrives from an untrusted end-user request. A fork that
   * reads `scope` to make an ACCESS decision MUST re-validate it against the
   * user's real entitlements server-side — a consumer-supplied scope is a
   * routing/context hint, never proof of authorization.
   */
  scope: consumerScopeSchema.optional(),
});

/** Consumer conversations list query (GET /api/v1/chat/conversations). */
export const consumerConversationsQuerySchema = paginationQuerySchema.extend({
  agentSlug: slugSchema.optional(),
});

/** Consumer conversation search query (GET /api/v1/chat/conversations/search). */
export const consumerConversationSearchSchema = paginationQuerySchema.extend({
  q: z.string().min(1).max(200),
});

export type ConsumerChatRequestInput = z.infer<typeof consumerChatRequestSchema>;
export type ConsumerConversationsQuery = z.infer<typeof consumerConversationsQuerySchema>;
export type ConsumerConversationSearchQuery = z.infer<typeof consumerConversationSearchSchema>;
export type AgentVisibility = z.infer<typeof agentVisibilitySchema>;

// ---------------------------------------------------------------------------
// Quiz scores
// ---------------------------------------------------------------------------

/** POST body for saving a quiz score. */
export const saveQuizScoreSchema = z
  .object({
    correct: z.number().int().min(0),
    total: z.number().int().min(1),
  })
  .refine((d) => d.correct <= d.total, {
    message: 'correct must be ≤ total',
    path: ['correct'],
  });

export type SaveQuizScoreInput = z.infer<typeof saveQuizScoreSchema>;

// ---------------------------------------------------------------------------
// Admin Audit Log
// ---------------------------------------------------------------------------

export const listAuditLogQuerySchema = paginationQuerySchema.extend({
  action: z.string().trim().max(50).optional(),
  entityType: z.string().trim().max(50).optional(),
  entityId: z.string().trim().max(50).optional(),
  userId: z.string().trim().max(50).optional(),
  dateFrom: z.coerce.date().optional(),
  dateTo: z.coerce.date().optional(),
  q: z.string().trim().min(1).max(100).optional(),
  /**
   * Rows made inside a support session (§121 t-825): `only` those, or `none`
   * of them. `supportGrantId` narrows to one grant's rows.
   */
  support: z.enum(['only', 'none']).optional(),
  supportGrantId: z.cuid().optional(),
});

/**
 * `POST /api/v1/admin/orchestration/embeddings/switch` and `.../estimate`
 * (§132 t-1252): the model to switch to, by the id its rows record, and its
 * provider's slug when more than one provider offers that id.
 */
export const embeddingSwitchModelSchema = z.object({
  modelId: z.string().trim().min(1).max(200),
  provider: z.string().trim().min(1).max(100).optional(),
});

export type EmbeddingSwitchModelInput = z.infer<typeof embeddingSwitchModelSchema>;

/**
 * `POST .../embeddings/switch/cutover` (§132 t-1253): whether to switch while
 * documents have not been re-embedded. Absent reads as false: switching
 * anyway is said, never assumed.
 */
export const embeddingSwitchCutoverSchema = z.object({
  acceptUnfinished: z.boolean().default(false),
});

export type EmbeddingSwitchCutoverInput = z.infer<typeof embeddingSwitchCutoverSchema>;
