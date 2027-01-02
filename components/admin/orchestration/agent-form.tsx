'use client';

/**
 * AgentForm (Phase 4 Session 4.2)
 *
 * Shared create / edit form for `AiAgent`. One `<form>`, eight shadcn tabs,
 * one PATCH (or POST). Tabs are layout, not save boundaries.
 *
 * Pattern follows `components/admin/feature-flag-form.tsx`:
 *   raw react-hook-form + `zodResolver`, no shadcn Form wrapper.
 *
 * Every non-trivial field is wrapped in `<FieldHelp>`. This is the
 * reference implementation of the contextual-help directive for the
 * rest of Phase 4 — copy the voice, not just the structure.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { useForm, type FieldErrors } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { z } from 'zod';
import {
  CONFIDENTIAL_GROUP_DESCRIPTIONS,
  CONFIDENTIAL_POLICY_LABELS,
  CONFIDENTIAL_TIGHTENING_POLICIES,
  isConfidentialTighteningPolicy,
  isTighteningMode,
  PRIVACY_MODE_LABELS,
  PRIVACY_TIGHTENING_MODES,
} from '@/lib/orchestration/privacy/settings-policy';
import { AlertCircle, Check, Loader2, Save, Scale, Shield } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { FieldHelp } from '@/components/ui/field-help';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Slider } from '@/components/ui/slider';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { SaveError } from '@/components/forms/form-error';
import { useSaveFailure } from '@/lib/hooks/use-save-failure';
import type { SaveFailure } from '@/lib/errors/save-error';
import { Textarea } from '@/components/ui/textarea';
import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { cn } from '@/lib/utils';
import { fieldLabels, fieldToTab } from '@/lib/orchestration/agents/agent-field-registry';
import { HISTORY_LOAD_LIMIT } from '@/lib/orchestration/chat/types';
import { Checkbox } from '@/components/ui/checkbox';
import {
  resolveEffectivePrompt,
  composeSystemPromptString,
} from '@/lib/orchestration/agents/resolve-effective-prompt';
import { ChatInterface } from '@/components/admin/orchestration/chat/chat-interface';
import { CliAuthoringHint } from '@/components/admin/orchestration/cli-authoring-hint';
import { InstructionsHistoryPanel } from '@/components/admin/orchestration/instructions-history-panel';
import { AgentCapabilitiesTab } from '@/components/admin/orchestration/agent-capabilities-tab';
import { AgentInviteTokensTab } from '@/components/admin/orchestration/agent-invite-tokens-tab';
import { AgentVersionHistoryTab } from '@/components/admin/orchestration/agent-version-history-tab';
import { PlatformBindingOwner } from '@/components/admin/orchestration/platform-binding-owner';
import { describeTunableFields } from '@/components/admin/orchestration/platform-agent-fields';
import { AgentTestCard } from '@/components/admin/orchestration/agent-test-card';
import { EmbedConfigPanel } from '@/components/admin/orchestration/agents/embed-config-panel';
import { KnowledgeAccessSection } from '@/components/admin/orchestration/knowledge-access-section';
import {
  ModelParamsFields,
  type ModelParamField,
  type ModelParamsValue,
} from '@/components/admin/orchestration/model-params-fields';
import { MAX_STOP_SEQUENCES, SERVICE_TIERS, VERBOSITIES } from '@/lib/orchestration/llm/types';
import {
  narrowProviderTools,
  narrowServiceTier,
  narrowVerbosity,
  providerToolsSchema,
} from '@/lib/orchestration/llm/model-params';
import { CodeExecutionField } from '@/components/admin/orchestration/code-execution-field';
import { WebSearchFields } from '@/components/admin/orchestration/web-search-fields';
import {
  REASONING_EFFORT_FORM_VALUES,
  ReasoningEffortSelect,
  toReasoningEffortFormValue,
} from '@/components/admin/orchestration/reasoning-effort-select';
import { slugSchema } from '@/lib/validations/common';
import { useTimeout } from '@/lib/hooks/use-timeout';
import type { EffectiveAgentDefaults, ModelOption } from '@/lib/orchestration/prefetch-helpers';
import type { AiAgent, AiProviderConfig } from '@/types/prisma';
import { SectionCard } from '@/components/admin/page-parts/section-card';

export type { ModelOption };

/**
 * Form schema — a hand-picked subset of the create schema. We keep the
 * client-side validation intentionally narrower than the server to avoid
 * divergence on the enum/record fields (metadata, providerConfig) that the
 * form doesn't expose.
 */
const agentFormSchema = z
  .object({
    name: z.string().min(1, 'Name is required').max(100),
    slug: slugSchema.min(1, 'Slug is required').max(100),
    // Set at create time only (via ?kind= query param); not editable on
    // existing agents. 'chat' or 'judge'.
    // `AiAgent.kind` is a free `String` column, not an enum —
    // the `eval-case-generator` platform agent is `kind: 'generator'` and
    // every org gets an instance of it (§116), so
    // one agent in a stock database is of a kind the old
    // `z.enum(['chat','judge'])` could not represent. The list returns every
    // kind when unfiltered, so an admin could open it and get a form that
    // failed validation on a field with no control anywhere on screen.
    kind: z.string().min(1),
    description: z.string().min(1, 'Description is required').max(5000),
    // Profile inheritance — see lib/orchestration/agents/resolve-effective-prompt.ts.
    profileId: z.string().nullable().optional(),
    persona: z.string().max(50000).nullable().optional(),
    guardrails: z.string().max(10000).nullable().optional(),
    personaMode: z.enum(['override', 'append']),
    voiceMode: z.enum(['override', 'append']),
    guardrailsMode: z.enum(['override', 'append']),
    systemInstructions: z.string().min(1, 'System instructions are required').max(50000),
    // Plain strings, NOT `.min(1)`. Empty means "this agent has no provider of
    // its own; resolve one per turn" — the dynamic-resolution contract, and on
    // a stock install that is EVERY agent (all 15 seeded rows ship
    // `provider: ''`). It is the normal state, not an edge case, so a form that
    // cannot represent it cannot edit most of the install. An empty value on
    // edit is therefore valid and simply not submitted; only `createFormSchema`
    // below requires these, and only for create.
    provider: z.string(),
    model: z.string(),
    temperature: z.number().min(0).max(2),
    maxTokens: z.number().int().min(1).max(200000),
    // Reasoning-effort bucket. `'auto'` is the form sentinel for "let
    // the provider apply its default" — Radix Select forbids empty-string
    // values, so we can't use `''` even though the column persists as
    // null. The submit handler translates `'auto'` → null.
    reasoningEffort: z.enum(REASONING_EFFORT_FORM_VALUES),
    stopSequences: z.array(z.string().min(1).max(200)).max(MAX_STOP_SEQUENCES),
    topP: z.number().min(0).max(1).nullable(),
    verbosity: z.enum(VERBOSITIES).nullable(),
    parallelToolCalls: z.boolean().nullable(),
    serviceTier: z.enum(SERVICE_TIERS).nullable(),
    providerTools: providerToolsSchema.nullable(),
    monthlyBudgetUsd: z.number().positive().max(10000).optional(),
    // Per-turn cap (improvement #39 runaway-loop guard). Optional /
    // nullable; null means "use the org default" or "no cap" if that
    // is also null. min(0.01) matches the API-side validator.
    maxCostPerTurnUsd: z.number().min(0.01).max(10000).nullable().optional(),
    isActive: z.boolean(),
    inputGuardMode: z.enum(['log_only', 'warn_and_continue', 'block']).nullable().optional(),
    outputGuardMode: z.enum(['log_only', 'warn_and_continue', 'block']).nullable().optional(),
    citationGuardMode: z.enum(['log_only', 'warn_and_continue', 'block']).nullable().optional(),
    privacyMode: z.enum(PRIVACY_TIGHTENING_MODES).nullable().optional(),
    privacyConfidentialPersonal: z.enum(CONFIDENTIAL_TIGHTENING_POLICIES).nullable().optional(),
    privacyConfidentialCommercial: z.enum(CONFIDENTIAL_TIGHTENING_POLICIES).nullable().optional(),
    maxHistoryTokens: z.number().int().min(1000).max(2000000).nullable().optional(),
    maxHistoryMessages: z.number().int().min(0).max(500).nullable().optional(),
    retentionDays: z.number().int().min(1).max(3650).nullable().optional(),
    visibility: z.enum(['internal', 'public', 'invite_only']),
    rateLimitRpm: z.number().int().min(1).max(10000).nullable().optional(),
    enableVoiceInput: z.boolean(),
    enableImageInput: z.boolean(),
    enableDocumentInput: z.boolean(),
    sendUncheckedAttachments: z.boolean(),
    runtimePromptManaged: z.boolean(),
    runtimePromptNote: z.string().max(2000).nullable().optional(),
    fallbackProviders: z.array(z.string()),
    knowledgeAccessMode: z.enum(['full', 'restricted']),
    knowledgeRetrievalMode: z.enum(['model', 'first_turn', 'every_turn', 'keywords']),
    knowledgeTriggerKeywords: z.string().optional(),
    knowledgeTagIds: z.array(z.string()),
    knowledgeDocumentIds: z.array(z.string()),
    topicBoundaries: z.string().optional(),
    brandVoiceInstructions: z.string().max(10000).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.knowledgeRetrievalMode === 'keywords') {
      const trimmed = (data.knowledgeTriggerKeywords ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (trimmed.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['knowledgeTriggerKeywords'],
          message: 'Add at least one trigger keyword when retrieval mode is "keywords".',
        });
      }
    }
  });

type AgentFormData = z.infer<typeof agentFormSchema>;

/**
 * Create-mode schema: `provider` and `model` really are required here, because
 * a brand-new agent has no row to inherit from and nothing resolved it. On
 * EDIT they stay optional — see `agentFormSchema` above and the
 * unauthored-field rule in `onSubmit`.
 */
const createFormSchema = agentFormSchema.superRefine((data, ctx) => {
  if (data.provider.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['provider'],
      message: 'Provider is required',
    });
  }
  if (data.model.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['model'],
      message: 'Model is required',
    });
  }
});

/**
 * Agent record as enriched by the admin GET endpoint — adds the flattened
 * id arrays for knowledge grants on top of the bare Prisma row. The form
 * needs both to seed the knowledgeAccessMode radio and the two MultiSelects.
 */
export type AgentWithGrants = AiAgent & {
  grantedTagIds?: string[];
  grantedDocumentIds?: string[];
  /**
   * On a system (platform) agent, what the API refuses to change and what
   * this org may tune — returned by `GET /agents/:id` from the same rule the
   * API enforces. `null` or absent for an org's own agent.
   */
  platformAgent?: {
    lockedFields: string[];
    tunableFields: string[];
    bindingsLocked: boolean;
    /** The platform picks this agent's provider and model while it owns them (t-818). */
    picksOwnBinding?: boolean;
    /** It does, and owns them now, so a version restore leaves them as they are (t-821). */
    bindingFollowsPlatform?: boolean;
  } | null;
  /**
   * Providers the agent names that its org is no longer approved for (§120
   * t-745), from `GET /agents/:id`. `null` when unknown (no org in scope, or the policy could not be read).
   */
  _unapprovedProviders?: string[] | null;
};

/** Slim profile summary passed to the form for the dropdown + preview. */
export interface AgentProfileSummary {
  id: string;
  name: string;
  slug: string;
  persona: string | null;
  brandVoiceInstructions: string | null;
  guardrails: string | null;
}

export interface AgentFormProps {
  mode: 'create' | 'edit';
  agent?: AgentWithGrants;
  /**
   * `approvedForOrg` is whether the org in context may use the provider
   * (§120 t-745): `false` disables the option, absent or `null` (unknown)
   * leaves it to the save to refuse.
   */
  providers:
    (AiProviderConfig & { apiKeyPresent?: boolean; approvedForOrg?: boolean | null })[] | null;
  models: ModelOption[] | null;
  /**
   * Server-resolved effective defaults. Used to pre-fill provider/model
   * when the agent ships with empty strings (system-seeded agents like
   * pattern-advisor) or when creating a new agent on a freshly-configured
   * deployment. Optional for backwards-compatibility with older callers.
   */
  effectiveDefaults?: EffectiveAgentDefaults;
  /**
   * Available inheritance profiles, loaded by the parent server page so
   * the dropdown populates without a client-side fetch. Optional — when
   * omitted, the profile selector is hidden (agent behaves as today).
   */
  profiles?: AgentProfileSummary[];
}

function toSlug(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 100);
}

/**
 * The first message in a nested react-hook-form error (an object field's, or
 * one of its list's), for a field that shows one line under it.
 */
function firstErrorMessage(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  if ('message' in error && typeof error.message === 'string' && error.message) {
    return error.message;
  }
  for (const [key, child] of Object.entries(error)) {
    // `ref` is the input's DOM element, not a nested error.
    if (key === 'ref') continue;
    const message = firstErrorMessage(child);
    if (message) return message;
  }
  return undefined;
}

/**
 * Server path → the field that shows its message. Only fields that render
 * `errors.x` are listed; every other path joins the summary by Save
 * (`.context/ui/form-errors.md`). A field shown only in some states is added
 * in the form while it shows: a message put on a field that isn't on the page
 * would show nowhere.
 */
const SERVER_FIELDS: Partial<Record<string, keyof AgentFormData>> = {
  name: 'name',
  slug: 'slug',
  description: 'description',
  retentionDays: 'retentionDays',
  provider: 'provider',
  model: 'model',
  maxTokens: 'maxTokens',
  monthlyBudgetUsd: 'monthlyBudgetUsd',
  maxCostPerTurnUsd: 'maxCostPerTurnUsd',
  rateLimitRpm: 'rateLimitRpm',
  maxHistoryTokens: 'maxHistoryTokens',
  maxHistoryMessages: 'maxHistoryMessages',
  persona: 'persona',
  systemInstructions: 'systemInstructions',
  guardrails: 'guardrails',
  brandVoiceInstructions: 'brandVoiceInstructions',
};

/** The tabs that hold form fields, in the order they are shown. */
const FIELD_TABS = ['general', 'model', 'instructions'] as const;

/** The first tab, in tab order, holding any of `fields`; undefined for none. */
function tabHolding(fields: readonly string[]): string | undefined {
  const tabs = fieldToTab();
  return FIELD_TABS.find((t) => fields.some((f) => tabs[f]?.toLowerCase() === t));
}

/** An agent row's model parameters as the form holds them. */
function toModelParamsValue(
  agent:
    | {
        stopSequences: string[];
        topP: number | null;
        verbosity: string | null;
        parallelToolCalls: boolean | null;
        serviceTier: string | null;
      }
    | null
    | undefined
): ModelParamsValue {
  return {
    stopSequences: agent?.stopSequences ?? [],
    topP: agent?.topP ?? null,
    verbosity: narrowVerbosity(agent?.verbosity) ?? null,
    parallelToolCalls: agent?.parallelToolCalls ?? null,
    serviceTier: narrowServiceTier(agent?.serviceTier) ?? null,
  };
}

/** The agent's confidential-content policy fields (§130), one select each. */
const CONFIDENTIAL_FIELDS = [
  'privacyConfidentialPersonal',
  'privacyConfidentialCommercial',
] as const;

type ConfidentialField = (typeof CONFIDENTIAL_FIELDS)[number];

/** Each field's label from the core field registry, its one source, and its group's wording. */
const CONFIDENTIAL_FIELD_TEXT: Record<ConfidentialField, { label: string; help: string }> = {
  privacyConfidentialPersonal: {
    label: fieldLabels().privacyConfidentialPersonal,
    help: CONFIDENTIAL_GROUP_DESCRIPTIONS.personal,
  },
  privacyConfidentialCommercial: {
    label: fieldLabels().privacyConfidentialCommercial,
    help: CONFIDENTIAL_GROUP_DESCRIPTIONS.commercial,
  },
};

export function AgentForm({
  mode,
  agent,
  providers,
  models,
  effectiveDefaults,
  profiles,
}: AgentFormProps) {
  // English-only (#1450): the console stays English, catalogued so an app can reword the tenant.
  const tEn = useTranslations('englishOnly.orchestration.agentForm');
  const router = useRouter();
  const searchParams = useSearchParams();
  const schedule = useTimeout();
  const isEdit = mode === 'edit';

  // A platform agent's fields split into the platform's (read-only here) and
  // the org's (§116 t-725). The API sends the split; a group is locked only
  // when every field in it is.
  const platformAgent = isEdit ? (agent?.platformAgent ?? null) : null;
  const lockedFields = useMemo(() => new Set(platformAgent?.lockedFields ?? []), [platformAgent]);
  // Each locked control is disabled on its own rather than through a
  // fieldset: a disabled fieldset also disables the <FieldHelp> buttons
  // inside it, and a locked field's help is still worth reading.
  const locked = (field: string): boolean => lockedFields.has(field);

  // On a fresh create, honour `?kind=judge` from the URL (used by the
  // "Create custom judge" CTA in the run-create form). On edit, the
  // existing agent's kind is the source of truth.
  const initialKind: string = isEdit
    ? (agent?.kind ?? 'chat')
    : searchParams.get('kind') === 'judge'
      ? 'judge'
      : 'chat';

  const [submitting, setSubmitting] = useState(false);
  const [saved, setSaved] = useState(false);
  const [tab, setTab] = useState('general');
  const [slugTouched, setSlugTouched] = useState(isEdit);

  /**
   * Did the OPERATOR choose the provider / model, as opposed to the form
   * previewing what the runtime would resolve?
   *
   * Explicit state rather than react-hook-form's `dirtyFields`, because
   * "differs from the default" is not the same question. It answers wrongly at
   * both ends: picking the value already displayed is not a diff, and a
   * form-initiated `setValue` is. Authorship is a fact about who acted, so it
   * is recorded when they act.
   */
  const [authored, setAuthored] = useState({ provider: false, model: false });
  const authorProvider = () => setAuthored((a) => ({ ...a, provider: true }));
  const authorModel = () => setAuthored((a) => ({ ...a, model: true }));

  const providerFallback = !providers || providers.length === 0;

  // A provider the org is not approved for is offered disabled, with the
  // reason, rather than hidden (§120 t-745) — unless the agent already holds
  // it: the save refuses only what a write introduces, so keeping, swapping
  // or dropping a held provider stays possible.
  const heldProviders = useMemo(
    () => new Set(isEdit ? [agent?.provider ?? '', ...(agent?.fallbackProviders ?? [])] : []),
    [isEdit, agent?.provider, agent?.fallbackProviders]
  );
  const notApproved = (p: { slug: string; approvedForOrg?: boolean | null }): boolean =>
    p.approvedForOrg === false && !heldProviders.has(p.slug);
  const someNotApproved = (providers ?? []).some((p) => p.approvedForOrg === false);
  const modelFallback = !models || models.length === 0;

  // Resolve the provider/model to seed into the form. Important: use `||`
  // not `??` so empty strings on system-seeded agents (pattern-advisor,
  // quiz-master, mcp-system, model-auditor) fall through to the
  // server-resolved effective defaults instead of leaving the Select
  // unselected and forcing the model field into text-input fallback mode.
  //
  // There is deliberately NO hardcoded vendor at the end of either chain.
  // `getEffectiveAgentDefaults` returns an empty provider exactly when it
  // could not resolve one — nothing configured, nothing reachable, or a fork's
  // `registerProviderEligibility` rule permitting nothing for
  // `source: 'primary'` (a rule that throws fails closed to the same empty
  // set).
  //
  // ON EDIT THE PREVIEW IS NOT PUT INTO FORM STATE AT ALL. It is rendered
  // beside the field instead (`previewProvider` below). The payload carries
  // only fields the operator authored, and the authorship test is "this value
  // differs from the default" — so seeding the default WITH the preview makes
  // choosing the previewed value indistinguishable from not touching it.
  // Radix does not even fire `onValueChange` when you pick the option already
  // displayed, so an operator who opened the Select specifically to PIN
  // `anthropic` would get "Saved" and an unchanged row, while the hint beside
  // it promised the opposite. Starting empty means any pick is a real change,
  // so it is dirty, so it is sent.
  //
  // On create there is no row to inherit from and every field is submitted, so
  // the preview is a genuine starting value there.
  const initialProvider = isEdit ? (agent?.provider ?? '') : (effectiveDefaults?.provider ?? '');
  const initialModel = isEdit ? (agent?.model ?? '') : (effectiveDefaults?.model ?? '');

  /** What the runtime would resolve right now — shown, never submitted. */
  const previewProvider = agent?.provider ? '' : (effectiveDefaults?.provider ?? '');
  const previewModel = agent?.model ? '' : (effectiveDefaults?.model ?? '');

  const {
    register,
    handleSubmit,
    setValue,
    setError,
    watch,
    reset,
    getValues,
    formState: { errors, isDirty },
  } = useForm<AgentFormData>({
    resolver: zodResolver(isEdit ? agentFormSchema : createFormSchema),
    defaultValues: {
      name: agent?.name ?? '',
      slug: agent?.slug ?? '',
      kind: initialKind,
      description: agent?.description ?? '',
      systemInstructions: agent?.systemInstructions ?? '',
      provider: initialProvider,
      model: initialModel,
      temperature: agent?.temperature ?? 0.7,
      maxTokens: agent?.maxTokens ?? 4096,
      reasoningEffort: toReasoningEffortFormValue(agent?.reasoningEffort),
      ...toModelParamsValue(agent),
      providerTools: narrowProviderTools(agent?.providerTools) ?? null,
      monthlyBudgetUsd: agent?.monthlyBudgetUsd ?? undefined,
      maxCostPerTurnUsd: agent?.maxCostPerTurnUsd ?? null,
      isActive: agent?.isActive ?? true,
      inputGuardMode: (agent?.inputGuardMode as AgentFormData['inputGuardMode']) ?? null,
      outputGuardMode: (agent?.outputGuardMode as AgentFormData['outputGuardMode']) ?? null,
      citationGuardMode: (agent?.citationGuardMode as AgentFormData['citationGuardMode']) ?? null,
      privacyMode: isTighteningMode(agent?.privacyMode) ? agent.privacyMode : null,
      privacyConfidentialPersonal: isConfidentialTighteningPolicy(
        agent?.privacyConfidentialPersonal
      )
        ? agent.privacyConfidentialPersonal
        : null,
      privacyConfidentialCommercial: isConfidentialTighteningPolicy(
        agent?.privacyConfidentialCommercial
      )
        ? agent.privacyConfidentialCommercial
        : null,
      maxHistoryTokens: agent?.maxHistoryTokens ?? null,
      maxHistoryMessages: agent?.maxHistoryMessages ?? null,
      retentionDays: agent?.retentionDays ?? null,
      visibility: (agent?.visibility as AgentFormData['visibility']) ?? 'internal',
      rateLimitRpm: agent?.rateLimitRpm ?? null,
      enableVoiceInput: agent?.enableVoiceInput ?? false,
      enableImageInput: agent?.enableImageInput ?? false,
      enableDocumentInput: agent?.enableDocumentInput ?? false,
      sendUncheckedAttachments: agent?.sendUncheckedAttachments ?? false,
      runtimePromptManaged: agent?.runtimePromptManaged ?? false,
      runtimePromptNote: agent?.runtimePromptNote ?? null,
      fallbackProviders: agent?.fallbackProviders ?? [],
      knowledgeAccessMode:
        (agent?.knowledgeAccessMode as 'full' | 'restricted' | undefined) ?? 'full',
      knowledgeRetrievalMode:
        (agent?.knowledgeRetrievalMode as AgentFormData['knowledgeRetrievalMode'] | undefined) ??
        'model',
      knowledgeTriggerKeywords: agent?.knowledgeTriggerKeywords?.join(', ') ?? '',
      knowledgeTagIds: agent?.grantedTagIds ?? [],
      knowledgeDocumentIds: agent?.grantedDocumentIds ?? [],
      topicBoundaries: agent?.topicBoundaries?.join(', ') ?? '',
      brandVoiceInstructions: agent?.brandVoiceInstructions ?? null,
      profileId: agent?.profileId ?? null,
      persona: agent?.persona ?? null,
      guardrails: agent?.guardrails ?? null,
      personaMode: (agent?.personaMode as 'override' | 'append') ?? 'override',
      voiceMode: (agent?.voiceMode as 'override' | 'append') ?? 'override',
      guardrailsMode: (agent?.guardrailsMode as 'override' | 'append') ?? 'override',
    },
  });

  const currentRuntimePromptManaged = watch('runtimePromptManaged');
  const currentRetrievalMode = watch('knowledgeRetrievalMode');
  const serverFields = useMemo(
    (): Partial<Record<string, keyof AgentFormData>> => ({
      ...SERVER_FIELDS,
      ...(currentRuntimePromptManaged ? { runtimePromptNote: 'runtimePromptNote' } : {}),
      ...(currentRetrievalMode === 'keywords'
        ? { knowledgeTriggerKeywords: 'knowledgeTriggerKeywords' }
        : {}),
    }),
    [currentRuntimePromptManaged, currentRetrievalMode]
  );
  /**
   * What a save validation blocked says by Save. Without it the button click
   * is a silent no-op — `provider` and `model` live on the Model tab, so an
   * operator sitting on General sees nothing happen and gets no reason why.
   * That dead end became reachable far more often once the form stopped
   * inventing a provider when none could be resolved (t-661): refusing to
   * submit is the correct behaviour, but refusing silently is not. The hook
   * re-runs it as the fields change, so the list shrinks as they are fixed
   * (t-1029).
   */
  const summariseBlocked = useCallback(
    (formErrors: FieldErrors<AgentFormData>): SaveFailure<keyof AgentFormData> => {
      const labels = fieldLabels();
      const tabs = fieldToTab();

      // In the schema's order, which is the form's: the resolver hands errors
      // back sorted by the length of the field's name (@hookform/resolvers
      // 7.0.27), so its order would list Model before Provider. This also
      // leaves out `root`, react-hook-form's own key for form-level issues. It
      // is not a field and has no control to point at, so rendering it would
      // send the operator hunting for a "root" input that does not exist.
      const keys = Object.keys(agentFormSchema.shape).filter((key) => key in formErrors);

      // Group by tab, because the fields that block a save are routinely NOT on
      // the tab the operator is looking at — provider and model live on Model
      // while the save button sits under General. Labels come from the agent
      // field registry so the banner says what the <Label> says; the humanised
      // key is only a fallback for a form field the registry does not describe.
      const byTab = new Map<string, string[]>();
      for (const key of keys) {
        const label = labels[key] ?? key.replace(/([A-Z])/g, ' $1').toLowerCase();
        const tab = tabs[key] ?? 'Other';
        const bucket = byTab.get(tab);
        if (bucket) bucket.push(label);
        else byTab.set(tab, [label]);
      }

      // The fields go to <SaveError> too, so it brings their tab forward and
      // focuses the first, as it does for fields the server rejected.
      return {
        message:
          byTab.size > 0
            ? `Cannot save — these fields need attention. ${[...byTab.entries()]
                .map(([tab, fields]) => `${tab}: ${fields.join(', ')}`)
                .join(' · ')}`
            : 'Cannot save — some required fields are missing.',
        stale: false,
        fields: keys.flatMap((key) => {
          const field = serverFields[key];
          const message = field && firstErrorMessage(formErrors[field]);
          return field && message ? [{ field, message }] : [];
        }),
      };
    },
    [serverFields]
  );
  const save = useSaveFailure({
    fallback: 'Could not save agent. Try again in a moment.',
    fields: serverFields,
    setError,
    errors,
    summarise: summariseBlocked,
  });

  const currentProvider = watch('provider');
  const currentModel = watch('model');
  const currentTemp = watch('temperature');
  const currentName = watch('name');
  const currentInstructions = watch('systemInstructions');
  const currentIsActive = watch('isActive');
  const currentVoiceInput = watch('enableVoiceInput');
  const currentImageInput = watch('enableImageInput');
  const currentDocumentInput = watch('enableDocumentInput');
  const currentSendUnchecked = watch('sendUncheckedAttachments');
  const currentInputGuard = watch('inputGuardMode');
  const currentOutputGuard = watch('outputGuardMode');
  const currentCitationGuard = watch('citationGuardMode');
  const currentPrivacyMode = watch('privacyMode');
  // Set, but not a mode this version knows: the agent's calls are refused
  // until one is chosen, and a save that leaves the field alone keeps it.
  const [privacyModeChosen, setPrivacyModeChosen] = useState(false);
  // The stored value, not the prop: a version restore replaces it.
  const [storedPrivacyMode, setStoredPrivacyMode] = useState<string | null>(
    agent?.privacyMode ?? null
  );
  const storedPrivacyModeUnknown =
    storedPrivacyMode !== null && !isTighteningMode(storedPrivacyMode);
  // The same for the confidential-content policies (§130): a stored value
  // this version does not know is kept until the admin chooses one.
  const [storedConfidential, setStoredConfidential] = useState<
    Record<ConfidentialField, string | null>
  >({
    privacyConfidentialPersonal: agent?.privacyConfidentialPersonal ?? null,
    privacyConfidentialCommercial: agent?.privacyConfidentialCommercial ?? null,
  });
  const [confidentialChosen, setConfidentialChosen] = useState<ReadonlySet<ConfidentialField>>(
    new Set()
  );
  const confidentialUnknown = (field: ConfidentialField): boolean =>
    storedConfidential[field] !== null &&
    !isConfidentialTighteningPolicy(storedConfidential[field]) &&
    !confidentialChosen.has(field);
  const currentVisibility = watch('visibility');
  const currentProfileId = watch('profileId');
  const currentPersona = watch('persona');
  const currentGuardrails = watch('guardrails');
  const currentVoice = watch('brandVoiceInstructions');
  const currentPersonaMode = watch('personaMode');
  const currentVoiceMode = watch('voiceMode');
  const currentGuardrailsMode = watch('guardrailsMode');

  // Resolve the live effective prompt for the preview card on the
  // Instructions tab. Uses the same pure helper that the chat handler
  // and workflow agent_call executor use, so what the operator sees in
  // the preview is byte-identical to what the LLM will receive.
  const selectedProfile = useMemo(
    () => (currentProfileId ? (profiles?.find((p) => p.id === currentProfileId) ?? null) : null),
    [profiles, currentProfileId]
  );
  const effectivePrompt = useMemo(
    () =>
      resolveEffectivePrompt(
        {
          systemInstructions: currentInstructions ?? '',
          persona: currentPersona,
          brandVoiceInstructions: currentVoice,
          guardrails: currentGuardrails,
          personaMode: currentPersonaMode,
          voiceMode: currentVoiceMode,
          guardrailsMode: currentGuardrailsMode,
        },
        selectedProfile
      ),
    [
      currentInstructions,
      currentPersona,
      currentVoice,
      currentGuardrails,
      currentPersonaMode,
      currentVoiceMode,
      currentGuardrailsMode,
      selectedProfile,
    ]
  );

  // Auto-generate slug from name in create mode until the user edits the slug.
  useEffect(() => {
    if (isEdit || slugTouched) return;
    if (currentName) setValue('slug', toSlug(currentName), { shouldValidate: false });
  }, [currentName, slugTouched, isEdit, setValue]);

  // Filter the matrix down to models for the selected provider, then
  // synthesise a "legacy" entry when editing an agent whose ORIGINALLY
  // saved model is no longer in the matrix (matrix row deactivated or
  // deleted since the agent was last saved). We key off the raw
  // `agent.model` prop — NOT the form-state `currentModel` — so the
  // synthesised entry only fires for a genuinely-saved value and never
  // for one the form merely resolved (the system default chat model, or
  // whatever the reset effect below picked). It used to guard against a
  // hardcoded `'claude-opus-4-6'` seed too; that literal is gone, but
  // keying off the row rather than form state is what makes it true for
  // every resolved value, not just that one. The
  // entry renders with an amber "no longer in matrix" badge so the
  // operator knows to pick a replacement before saving; without it,
  // the auto-reset effect below would silently change the model on
  // first edit and the saved selection would be lost.
  const filteredModels = useMemo(() => {
    const matched = models?.filter((m) => m.provider === currentProvider) ?? [];
    const savedModel = agent?.model ?? '';
    const savedProvider = agent?.provider ?? '';
    // Only synthesise when (a) we're editing, (b) the agent ROW had a
    // non-empty model saved, (c) the saved provider matches the current
    // selection (synthesising a legacy entry for a different provider's
    // model would be misleading), and (d) that saved model isn't
    // already in the matched list.
    if (
      !isEdit ||
      savedModel.length === 0 ||
      savedProvider !== currentProvider ||
      matched.some((m) => m.id === savedModel)
    ) {
      return matched;
    }
    // `isLegacy` is a UI-only flag carried alongside the ModelOption
    // shape — the SelectItem render branches on it for the badge.
    const legacyEntry: ModelOption & { isLegacy: true } = {
      provider: savedProvider,
      id: savedModel,
      isLegacy: true,
    };
    return [legacyEntry, ...matched];
  }, [models, currentProvider, isEdit, agent?.model, agent?.provider]);

  // Derive capability flags for the currently-selected model so we can
  // pre-emptively disable image/document toggles when the model can't
  // handle that modality. The runtime gate in `streaming-handler.ts` is
  // still the authoritative check, but disabling the toggle in the
  // form stops the operator from saving an unreachable configuration
  // and getting a confusing SSE error at send time. The toggle's
  // saved on/off VALUE is preserved across model swaps — if the
  // operator switches back to a compatible model later, their intent
  // is restored. Unknown capabilities (registry-only models that
  // bypass the matrix) fall through to "enabled" so we don't lock
  // operators out of working configurations.
  const currentModelInfo = filteredModels.find((m) => m.id === currentModel);
  const currentModelCapabilities = currentModelInfo?.capabilities;
  // When capabilities are unknown (no matrix row) we default to
  // enabled — let the runtime gate decide. When capabilities ARE
  // known, the toggle is disabled iff the relevant capability is
  // absent.
  const supportsVision =
    currentModelCapabilities === undefined || currentModelCapabilities.includes('vision');
  const supportsDocuments =
    currentModelCapabilities === undefined || currentModelCapabilities.includes('documents');

  // When provider changes, reset model if the current value doesn't belong to the new provider.
  const providerChangedOnce = useRef(false);
  useEffect(() => {
    // The FIRST run is mount, not a change. Marking the model dirty there would
    // attribute to the operator a value they never picked — the same defect
    // this form just stopped committing for `provider` — and would also leave
    // `isDirty` true on an untouched page, so simply opening an agent and
    // navigating away raised the unsaved-changes prompt.
    providerChangedOnce.current = true;

    if (modelFallback || !currentProvider) return;
    const valid = filteredModels.some((m) => m.id === currentModel);
    if (!valid && filteredModels.length > 0) {
      // Deliberately NOT marked as authored. This is the form picking a
      // plausible model to display, which is the same kind of act as previewing
      // a provider — and the whole point of this file is that what the form
      // chose is not what the operator decided. An earlier cut did mark it, to
      // make good on a sentence claiming "changing the provider updates both
      // halves of the binding"; that was writing code to satisfy prose. If the
      // operator wants this model, they select it, and then it is theirs.
      setValue('model', filteredModels[0].id, { shouldValidate: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentProvider]);

  // When provider changes, remove it from fallbackProviders if it was previously a fallback.
  useEffect(() => {
    const current = watch('fallbackProviders');
    const filtered = current.filter((p: string) => p !== currentProvider);
    if (filtered.length !== current.length) {
      setValue('fallbackProviders', filtered);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentProvider]);

  // Warn before navigating away with unsaved changes.
  useEffect(() => {
    if (!isDirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [isDirty]);

  // Validation blocked the submit (see `summariseBlocked`); the summary by
  // Save then follows the fields as they are fixed.
  const onInvalid = (formErrors: FieldErrors<AgentFormData>) => {
    setSaved(false);
    save.invalid(formErrors);
  };

  const onSubmit = async (data: AgentFormData) => {
    setSubmitting(true);
    setSaved(false);

    // Transform comma-separated strings into arrays for the API and map the
    // form's knowledgeTagIds / knowledgeDocumentIds onto the API contract
    // (grantedTagIds / grantedDocumentIds).
    const { knowledgeTagIds, knowledgeDocumentIds, reasoningEffort, ...rest } = data;
    const payload = {
      ...rest,
      // `'auto'` is the form sentinel for "let the runtime use the
      // provider default" — persist as null so the DB column matches.
      reasoningEffort: reasoningEffort === 'auto' ? null : reasoningEffort,
      topicBoundaries: rest.topicBoundaries
        ? rest.topicBoundaries
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [],
      knowledgeTriggerKeywords: rest.knowledgeTriggerKeywords
        ? rest.knowledgeTriggerKeywords
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [],
      grantedTagIds: knowledgeTagIds,
      grantedDocumentIds: knowledgeDocumentIds,
    };

    try {
      if (isEdit && agent) {
        // ── Never send a field the operator did not author. ──
        //
        // Three of this form's fields hold values it RESOLVED rather than
        // values a human chose: `provider` and `model` are pre-filled from
        // `getEffectiveAgentDefaults` (a preview of what the runtime would
        // pick) when the row itself is empty, and `kind` has no control at
        // all. PATCH is partial, so omitting them leaves the column alone.
        //
        // This is the fix for the whole class this file kept producing. The
        // form was using one value as both the PREVIEW of what the runtime
        // will resolve and the PAYLOAD of what the operator decided; every
        // symptom followed from that. A resolved provider written back turns a
        // dynamically-resolving agent into a permanently pinned one — which is
        // what `|| 'anthropic'` did with a forbidden provider, and what an
        // unrelated typo fix would otherwise do with a merely-unapproved one.
        // On a stock install ALL 15 seeded agents have `provider: ''`, so this
        // is the normal path, not a corner.
        //
        // `dirtyFields` is the authorship test: react-hook-form marks a field
        // dirty only when its value diverges from `defaultValues`, so a
        // pre-filled preview the operator never touched is not dirty, while a
        // provider they picked from the Select is. Empty is excluded too —
        // there is no way to clear these through the UI, and the API's
        // `updateAgentObjectSchema` requires non-empty when present.
        const editPayload: Record<string, unknown> = { ...payload };
        delete editPayload.kind;
        // A platform agent's platform-owned fields are read-only here and the
        // API refuses a change to them, so they are never sent (§116 t-725).
        for (const field of lockedFields) delete editPayload[field];
        if (!authored.provider || data.provider.length === 0) delete editPayload.provider;
        // A stored privacy mode this version cannot show is kept unless the
        // admin chose another: the select shows it as "the install's mode",
        // and sending that would loosen a protection nobody chose to (§127).
        if (storedPrivacyModeUnknown && !privacyModeChosen) delete editPayload.privacyMode;
        for (const field of CONFIDENTIAL_FIELDS) {
          if (confidentialUnknown(field)) delete editPayload[field];
        }
        if (!authored.model || data.model.length === 0) delete editPayload.model;

        await apiClient.patch<AiAgent>(API.ADMIN.ORCHESTRATION.agentById(agent.id), {
          body: editPayload,
        });
        // Re-seed the form with what we just saved so dirty-state clears.
        reset(data);
        // Authorship describes edits made since the form was last seeded. The
        // save re-seeds it, so the slate is clean again.
        setAuthored({ provider: false, model: false });
        // Re-render the server page with the saved row, so what it derives
        // from the agent follows the save: the stranded-provider banner, and
        // which providers this form treats as held (§120 t-745). Form state
        // is seeded from `defaultValues` only, so this does not reset it.
        router.refresh();
        setSaved(true);
        schedule(() => setSaved(false), 2500);
      } else {
        const created = await apiClient.post<AiAgent>(API.ADMIN.ORCHESTRATION.AGENTS, {
          body: payload,
        });
        router.push(`/admin/orchestration/agents/${created.id}`);
      }
    } catch (err) {
      save.report(err);
    } finally {
      setSubmitting(false);
    }
  };

  const currentProviderId = providers?.find((p) => p.slug === currentProvider)?.id ?? null;

  return (
    <form
      method="post"
      noValidate
      onSubmit={save.submit(handleSubmit(onSubmit, onInvalid))}
      className="space-y-6"
    >
      {/* Sticky action bar, with the save error under it so it stays in view */}
      <div className="bg-canvas/95 sticky top-0 z-10 -mx-2 space-y-2 border-b px-2 py-3 backdrop-blur">
        <div className="flex items-center justify-between">
          <div>
            <div className="flex items-center gap-2">
              {isEdit && agent?.isSystem && (
                <Badge variant="secondary" className="gap-1 px-1.5 py-0 text-[10px] font-medium">
                  <Shield className="h-3 w-3" />
                  System
                </Badge>
              )}
              {(isEdit ? agent?.kind === 'judge' : initialKind === 'judge') && (
                <Badge
                  variant="outline"
                  className="border-tone-warning-foreground/30 text-tone-warning-foreground gap-1 px-1.5 py-0 text-[10px] font-medium"
                >
                  <Scale className="h-3 w-3" />
                  Judge
                </Badge>
              )}
            </div>
            {isEdit && <p className="text-muted-foreground font-mono text-xs">{agent?.slug}</p>}
            {!isEdit && initialKind === 'judge' && (
              <p className="text-muted-foreground mt-0.5 text-xs">
                The system instructions you write below ARE the rubric. The evaluation worker sends
                the case as a structured user message; the judge responds with{' '}
                <code className="bg-muted rounded px-1 text-[10px]">
                  {'{"score": ..., "reasoning": "..."}'}
                </code>{' '}
                JSON.
              </p>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" asChild>
              <Link href="/admin/orchestration/agents">Cancel</Link>
            </Button>
            <Button type="submit" disabled={submitting || saved}>
              {submitting ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Saving…
                </>
              ) : saved ? (
                <>
                  <Check className="mr-2 h-4 w-4" />
                  Saved
                </>
              ) : (
                <>
                  <Save className="mr-2 h-4 w-4" />
                  {isEdit ? 'Save changes' : 'Create agent'}
                </>
              )}
            </Button>
          </div>
        </div>
        <SaveError
          failure={save.failure}
          onRevealField={(fields) => {
            const holding = tabHolding(fields);
            if (holding) setTab(holding);
          }}
        />
      </div>

      {!isEdit && <CliAuthoringHint resource="agents" />}

      {/* Above the tabs: every tab has locked controls to explain. */}
      {isEdit && agent?.isSystem && (
        <div
          data-testid="platform-agent-banner"
          className="border-tone-warning-foreground/50 bg-tone-warning text-tone-warning-foreground flex items-center gap-2 rounded-md border p-3 text-sm"
        >
          <Shield className="h-4 w-4 shrink-0" />
          <span>
            {tEn('platformAgent', {
              capabilities: platformAgent?.bindingsLocked === false ? 'no' : 'yes',
              fields: describeTunableFields(platformAgent?.tunableFields ?? [], {
                capabilitiesToo: platformAgent?.bindingsLocked === false,
              }),
            })}
          </span>
        </div>
      )}

      <Tabs value={tab} onValueChange={setTab} className="w-full">
        <TabsList className="w-full justify-start">
          <TabsTrigger value="general">General</TabsTrigger>
          <TabsTrigger value="model">Model</TabsTrigger>
          <TabsTrigger value="instructions">Instructions</TabsTrigger>
          <TabsTrigger
            value="capabilities"
            disabled={!isEdit}
            title={!isEdit ? 'Save the agent first to attach capabilities' : undefined}
          >
            Capabilities
          </TabsTrigger>
          <TabsTrigger
            value="invite-tokens"
            disabled={!isEdit || currentVisibility !== 'invite_only'}
            title={
              !isEdit
                ? 'Save the agent first to manage invite tokens'
                : currentVisibility !== 'invite_only'
                  ? 'Set visibility to "Invite only" to manage tokens'
                  : undefined
            }
          >
            Invite tokens
          </TabsTrigger>
          <TabsTrigger
            value="embed"
            disabled={!isEdit}
            title={!isEdit ? 'Save the agent first to manage embed tokens' : undefined}
          >
            Embed
          </TabsTrigger>
          <TabsTrigger
            value="versions"
            disabled={!isEdit}
            title={!isEdit ? 'Save the agent first to view version history' : undefined}
          >
            Versions
          </TabsTrigger>
          <TabsTrigger
            value="test"
            disabled={!isEdit}
            title={!isEdit ? 'Save the agent first to test a chat' : undefined}
          >
            Test
          </TabsTrigger>
        </TabsList>

        {/* ================= TAB 1 — GENERAL ================= */}
        <TabsContent value="general" className="pt-4">
          <SectionCard as="div">
            <div className="space-y-4">
              <div className="grid gap-2">
                <Label htmlFor="name">
                  Name{' '}
                  <FieldHelp title="Agent name">
                    A human-readable label. This is what admins and end-users see in lists and in
                    the chat UI.
                  </FieldHelp>
                </Label>
                <Input
                  id="name"
                  {...register('name')}
                  placeholder="Research Assistant"
                  disabled={locked('name')}
                />
                {errors.name && <p className="text-destructive text-xs">{errors.name.message}</p>}
              </div>

              <div className="grid gap-2">
                <Label htmlFor="slug">
                  Slug{' '}
                  <FieldHelp title="URL-safe identifier">
                    The stable identifier used in URLs and the chat stream endpoint. Auto-generated
                    from the name on first type, but you can edit it. Lowercase letters, numbers,
                    and hyphens only.
                  </FieldHelp>
                </Label>
                <Input
                  id="slug"
                  {...register('slug')}
                  onChange={(e) => {
                    setSlugTouched(true);
                    setValue('slug', e.target.value, { shouldValidate: true });
                  }}
                  disabled={isEdit}
                  className="font-mono"
                  placeholder="research-assistant"
                />
                {errors.slug && <p className="text-destructive text-xs">{errors.slug.message}</p>}
                {isEdit && (
                  <p className="text-muted-foreground text-xs">
                    Slug cannot be changed after creation.
                  </p>
                )}
              </div>

              <div className="grid gap-2">
                <Label htmlFor="description">
                  Description{' '}
                  <FieldHelp title="What this agent does">
                    A short summary that helps other admins understand this agent at a glance. It
                    appears on the agents list page and in search results. Keep it to one or two
                    sentences — e.g. &ldquo;Answers customer billing questions using the help docs
                    knowledge base&rdquo; or &ldquo;Triages incoming support requests and routes to
                    specialists.&rdquo;
                  </FieldHelp>
                </Label>
                <Textarea
                  id="description"
                  rows={3}
                  disabled={locked('description')}
                  {...register('description')}
                  placeholder="Summarizes research papers and answers follow-up questions."
                />
                {errors.description && (
                  <p className="text-destructive text-xs">{errors.description.message}</p>
                )}
              </div>

              {profiles && profiles.length > 0 && (
                <div className="grid gap-2">
                  <Label htmlFor="profileId">
                    Inherit from profile{' '}
                    <FieldHelp title="Agent profile" contentClassName="w-96">
                      <p>
                        Profiles supply default <strong>persona</strong>,{' '}
                        <strong>brand voice</strong>, and <strong>guardrails</strong>. Pick one to
                        inherit them; leave the matching fields below blank to use the
                        profile&apos;s text, populate them to override on this agent only.
                      </p>
                      <p className="mt-2">
                        Use the{' '}
                        <Link href="/admin/orchestration/agent-profiles" className="underline">
                          Agent Profiles
                        </Link>{' '}
                        page to create, edit, and review what each profile defines.
                      </p>
                    </FieldHelp>
                  </Label>
                  <Select
                    value={currentProfileId ?? '__none__'}
                    disabled={locked('profileId')}
                    onValueChange={(v) =>
                      setValue('profileId', v === '__none__' ? null : v, { shouldDirty: true })
                    }
                  >
                    <SelectTrigger id="profileId">
                      <SelectValue placeholder="No profile" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">No profile (agent-only)</SelectItem>
                      {profiles.map((p) => (
                        <SelectItem key={p.id} value={p.id}>
                          {p.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}

              <div className="flex items-center justify-between rounded-lg border p-4">
                <div className="space-y-0.5">
                  <Label htmlFor="isActive">
                    Active{' '}
                    <FieldHelp title="Is this agent available?">
                      Inactive agents are hidden from consumer lists and reject new chats. Existing
                      conversations, cost logs, and history are preserved. Default: on.
                    </FieldHelp>
                  </Label>
                  <p className="text-muted-foreground text-sm">
                    Toggle this off to pause the agent without deleting it.
                  </p>
                </div>
                <Switch
                  id="isActive"
                  checked={currentIsActive}
                  onCheckedChange={(v) => setValue('isActive', v)}
                  disabled={locked('isActive')}
                />
              </div>

              <div className="grid gap-2">
                <Label htmlFor="visibility">
                  Visibility{' '}
                  <FieldHelp title="Who can access this agent">
                    <strong>Internal</strong> — Admins only, via the dashboard. For internal tools,
                    testing, or sensitive data.
                    <br />
                    <br />
                    <strong>Public</strong> — Anyone with the chat URL. For support bots, Q&amp;A,
                    or open demos.
                    <br />
                    <br />
                    <strong>Invite only</strong> — Requires an invite token. For beta programs,
                    partner access, or gated agents. Use the Invite tokens tab above to create and
                    manage tokens.
                  </FieldHelp>
                </Label>
                <Select
                  value={currentVisibility}
                  disabled={locked('visibility')}
                  onValueChange={(v) =>
                    setValue('visibility', v as AgentFormData['visibility'], {
                      shouldValidate: true,
                    })
                  }
                >
                  <SelectTrigger id="visibility">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="internal">Internal</SelectItem>
                    <SelectItem value="public">Public</SelectItem>
                    <SelectItem value="invite_only">Invite only</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="grid gap-2">
                <Label htmlFor="retentionDays">
                  Conversation retention (days){' '}
                  <FieldHelp title="Auto-delete old conversations">
                    Conversations with no activity for this many days are automatically deleted,
                    including their messages and embeddings. Cleanup runs as part of the scheduled
                    maintenance job. Leave blank to keep conversations forever.
                  </FieldHelp>
                </Label>
                <Input
                  id="retentionDays"
                  type="number"
                  placeholder="Keep forever"
                  {...register('retentionDays', {
                    setValueAs: (v: string | number) =>
                      v === '' || v === null || v === undefined ? null : Number(v),
                  })}
                />
                {errors.retentionDays && (
                  <p className="text-destructive text-xs">{errors.retentionDays.message}</p>
                )}
              </div>
            </div>
          </SectionCard>
        </TabsContent>

        {/* ================= TAB 2 — MODEL ================= */}
        <TabsContent value="model" className="pt-4">
          <SectionCard as="div">
            <div className="space-y-4">
              {isEdit && agent && platformAgent?.picksOwnBinding && (
                <PlatformBindingOwner
                  agentId={agent.id}
                  bindingOwner={agent.bindingOwner}
                  // A save in flight counts: it re-seeds the form when it lands,
                  // which would put back the binding the hand-back replaced.
                  hasUnsavedChanges={isDirty || authored.provider || authored.model || submitting}
                  onHandedBack={(handedBack) => {
                    // The PATCH returns the row after its reconcile. Nothing else
                    // was unsaved (the control is disabled otherwise), so the form
                    // keeps its values and takes the row's provider and model,
                    // seeded as at mount: the row's own values, never the preview.
                    reset({
                      ...getValues(),
                      provider: handedBack.provider,
                      model: handedBack.model,
                    });
                    setAuthored({ provider: false, model: false });
                    // Re-render the server page, so the owner shown here and the
                    // restore dialog follow the hand-back.
                    router.refresh();
                  }}
                />
              )}
              {(providerFallback || modelFallback) && (
                <div className="border-tone-warning-foreground/50 bg-tone-warning rounded-md border p-3 text-sm">
                  We couldn&apos;t load the{' '}
                  {providerFallback && modelFallback
                    ? 'provider and model lists'
                    : providerFallback
                      ? 'provider list'
                      : 'model list'}{' '}
                  from the server. You can still enter{' '}
                  {providerFallback ? 'a provider slug and ' : ''}a model id by hand below.
                </div>
              )}

              <div className="grid gap-2">
                <Label htmlFor="provider">
                  Provider{' '}
                  <FieldHelp title="LLM provider">
                    The AI service that powers this agent (e.g. Anthropic for Claude, OpenAI for
                    GPT, or a local Ollama server). Each provider is configured on the{' '}
                    <Link href="/admin/orchestration/providers" className="underline">
                      Providers page
                    </Link>{' '}
                    with its own API key. If the selected provider&apos;s key is missing, this agent
                    won&apos;t be able to respond — look for the red &ldquo;no key&rdquo; indicator
                    in the dropdown. There is no default vendor: the field is pre-filled with the
                    provider this agent would actually use, and left empty when none could be
                    resolved.
                  </FieldHelp>
                  {someNotApproved && (
                    <FieldHelp
                      title={tEn('notApprovedTitle')}
                      ariaLabel="Why some providers are unavailable"
                    >
                      {tEn('notApprovedHelp')}
                    </FieldHelp>
                  )}
                </Label>
                {providerFallback ? (
                  <Input
                    id="provider"
                    {...register('provider', { onChange: authorProvider })}
                    className="font-mono"
                  />
                ) : (
                  <Select
                    value={currentProvider}
                    onValueChange={(v) => {
                      authorProvider();
                      setValue('provider', v, { shouldValidate: true, shouldDirty: true });
                    }}
                  >
                    <SelectTrigger id="provider">
                      <SelectValue placeholder="Pick a provider" />
                    </SelectTrigger>
                    <SelectContent>
                      {providers.map((p) => (
                        <SelectItem key={p.id} value={p.slug} disabled={notApproved(p)}>
                          <span className="flex items-center gap-2">
                            {p.name}
                            {p.apiKeyPresent ? (
                              <span className="text-tone-success-foreground text-xs">
                                ● key set
                              </span>
                            ) : (
                              <span className="text-tone-danger-foreground text-xs">● no key</span>
                            )}
                            {p.approvedForOrg === false && (
                              <span className="text-muted-foreground text-xs">
                                {tEn('notApprovedSuffix')}
                              </span>
                            )}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
                {isEdit && !agent?.provider && (
                  <p className="text-muted-foreground text-xs">
                    This agent has no provider of its own — it resolves one per turn
                    {previewProvider ? (
                      <>
                        , currently <code className="font-mono">{previewProvider}</code>
                      </>
                    ) : null}
                    . Leave this empty to keep it that way; saving other fields will not change it.{' '}
                    <strong className="font-medium">Selecting one pins it permanently</strong>, and
                    no policy will override it afterwards.
                  </p>
                )}
                {!isEdit && !currentProvider && (
                  <p className="text-muted-foreground text-xs">
                    No provider could be resolved automatically — none of the configured providers
                    may be active, reachable or permitted. Pick one to continue.
                  </p>
                )}
                {errors.provider && (
                  <p className="text-destructive text-xs">{errors.provider.message}</p>
                )}
              </div>

              {!providerFallback && providers.length > 1 && (
                <div className="grid gap-2">
                  <Label>
                    Fallback providers{' '}
                    <FieldHelp title="Automatic provider failover">{tEn('fallbackHelp')}</FieldHelp>
                  </Label>
                  <div className="space-y-2 rounded-md border p-3">
                    {providers
                      .filter((p) => p.slug !== currentProvider)
                      .map((p) => {
                        const checked = watch('fallbackProviders').includes(p.slug);
                        const disabled = notApproved(p);
                        return (
                          <label
                            key={p.id}
                            className={cn(
                              'flex items-center gap-2 text-sm',
                              disabled && 'text-muted-foreground'
                            )}
                          >
                            <input
                              type="checkbox"
                              className="border-border rounded"
                              checked={checked}
                              disabled={disabled}
                              onChange={(e) => {
                                const current = watch('fallbackProviders');
                                setValue(
                                  'fallbackProviders',
                                  e.target.checked
                                    ? [...current, p.slug]
                                    : current.filter((s: string) => s !== p.slug)
                                );
                              }}
                            />
                            {p.name}
                            <span className="text-muted-foreground font-mono text-xs">
                              {p.slug}
                            </span>
                            {p.approvedForOrg === false && (
                              <span className="text-muted-foreground text-xs">
                                {tEn('notApprovedSuffix')}
                              </span>
                            )}
                          </label>
                        );
                      })}
                  </div>
                </div>
              )}

              <div className="grid gap-2">
                <Label htmlFor="model">
                  Model{' '}
                  <FieldHelp title="Which model answers">
                    The specific AI model this agent uses. Changing it switches which model actually
                    answers — cost, speed, and quality all shift. Smaller models (e.g. Haiku, GPT-4o
                    mini) are faster and cheaper; larger models (e.g. Opus, GPT-4o) are more capable
                    but cost more per message. There is no default model: the field is pre-filled
                    from the system default chat model, and left empty when none is configured.
                  </FieldHelp>
                </Label>
                {modelFallback ? (
                  <Input
                    id="model"
                    {...register('model', { onChange: authorModel })}
                    className="font-mono"
                  />
                ) : filteredModels.length === 0 ? (
                  <>
                    <Select
                      value=""
                      onValueChange={(v) => {
                        authorModel();
                        setValue('model', v, { shouldValidate: true, shouldDirty: true });
                      }}
                      disabled
                    >
                      <SelectTrigger id="model">
                        <SelectValue placeholder="No models registered for this provider" />
                      </SelectTrigger>
                      <SelectContent />
                    </Select>
                    <p className="text-muted-foreground text-xs">
                      No models are registered for{' '}
                      <code className="font-mono">{currentProvider || '(no provider)'}</code>. Add
                      one on the{' '}
                      <Link href="/admin/orchestration/providers" className="underline">
                        Providers page
                      </Link>{' '}
                      or pick a different provider above.
                      {currentModel ? (
                        <>
                          {' '}
                          Saving now would keep <code className="font-mono">{currentModel}</code>,
                          which this provider does not list — the auto-reset only replaces a model
                          when the new provider has one to offer, so nothing has cleared it.
                        </>
                      ) : null}
                    </p>
                  </>
                ) : (
                  <Select
                    value={currentModel}
                    onValueChange={(v) => {
                      authorModel();
                      setValue('model', v, { shouldValidate: true, shouldDirty: true });
                    }}
                  >
                    <SelectTrigger id="model">
                      <SelectValue placeholder="Pick a model" />
                    </SelectTrigger>
                    {/* Cap the popover at 60% of viewport height so a provider
                    with 20–30+ models still scrolls instead of running off
                    the screen on shorter monitors. The primitive's default
                    `max-h-[--radix-select-content-available-height]` only
                    covers the space below the trigger; on mid-page short
                    screens that's not enough. Combines with the existing
                    overflow-y-auto in the SelectContent base styles. */}
                    <SelectContent className="max-h-[60vh]">
                      {filteredModels.map((m) => {
                        const isLegacy =
                          (m as ModelOption & { isLegacy?: boolean }).isLegacy === true;
                        return (
                          <SelectItem
                            key={`${m.provider}:${m.id}`}
                            value={m.id}
                            data-testid={isLegacy ? `model-option-legacy-${m.id}` : undefined}
                          >
                            <span className="flex items-center gap-2">
                              <span className={isLegacy ? 'italic' : undefined}>{m.id}</span>
                              {isLegacy ? (
                                <span className="bg-tone-warning text-tone-warning-foreground rounded px-1.5 py-0.5 text-[10px] font-medium tracking-wide uppercase">
                                  no longer in matrix
                                </span>
                              ) : m.tier ? (
                                <span className="text-muted-foreground text-xs">— {m.tier}</span>
                              ) : null}
                            </span>
                          </SelectItem>
                        );
                      })}
                    </SelectContent>
                  </Select>
                )}
                {isEdit && !agent?.model && (
                  <p className="text-muted-foreground text-xs">
                    This agent has no model of its own — it resolves one per turn
                    {previewModel ? (
                      <>
                        , currently <code className="font-mono">{previewModel}</code>
                      </>
                    ) : null}
                    . Leave this empty to keep it that way; saving other fields will not change it.{' '}
                    <strong className="font-medium">Selecting one pins it permanently.</strong>
                  </p>
                )}
                {errors.model && <p className="text-destructive text-xs">{errors.model.message}</p>}
              </div>

              <div className="grid gap-2">
                <Label>
                  Temperature: <span className="tabular-nums">{currentTemp.toFixed(2)}</span>{' '}
                  <FieldHelp title="Creativity dial">
                    How much the model varies its wording. 0 = always picks the most likely next
                    word (good for deterministic tasks). 1 = balanced. 2 = very creative, sometimes
                    incoherent. Default: <code>0.7</code>.
                  </FieldHelp>
                </Label>
                <Slider
                  min={0}
                  max={2}
                  step={0.05}
                  value={[currentTemp]}
                  onValueChange={([v]) => setValue('temperature', v, { shouldValidate: true })}
                  disabled={locked('temperature')}
                />
              </div>

              <div className="grid gap-2">
                <Label htmlFor="maxTokens">
                  Max output tokens{' '}
                  <FieldHelp title="Maximum reply length">
                    Upper bound on how long one reply can be, measured in tokens (roughly &frac34;
                    of a word — so 4 096 tokens &asymp; 3 000 words). Defaults to <code>4096</code>.
                    Only raise this if replies are getting cut off — higher values cost more on
                    every turn.
                  </FieldHelp>
                </Label>
                <Input
                  id="maxTokens"
                  type="number"
                  {...register('maxTokens', { valueAsNumber: true })}
                  disabled={locked('maxTokens')}
                />
                {errors.maxTokens && (
                  <p className="text-destructive text-xs">{errors.maxTokens.message}</p>
                )}
              </div>

              <ReasoningEffortSelect
                id="reasoningEffort"
                value={watch('reasoningEffort')}
                onChange={(v) => setValue('reasoningEffort', v, { shouldDirty: true })}
                disabled={locked('reasoningEffort')}
              />

              <ModelParamsFields
                idPrefix="agent"
                value={{
                  stopSequences: watch('stopSequences'),
                  topP: watch('topP'),
                  verbosity: watch('verbosity'),
                  parallelToolCalls: watch('parallelToolCalls'),
                  serviceTier: watch('serviceTier'),
                }}
                onChange={(patch) => {
                  for (const [field, v] of Object.entries(patch) as Array<
                    [ModelParamField, ModelParamsValue[ModelParamField]]
                  >) {
                    setValue(field, v as never, { shouldDirty: true, shouldValidate: true });
                  }
                }}
                isLocked={locked}
              />

              <WebSearchFields
                idPrefix="agent"
                value={watch('providerTools')}
                onChange={(next) =>
                  setValue('providerTools', next, { shouldDirty: true, shouldValidate: true })
                }
                disabled={locked('providerTools')}
                error={firstErrorMessage(errors.providerTools)}
              />

              <CodeExecutionField
                idPrefix="agent"
                value={watch('providerTools')}
                onChange={(next) =>
                  setValue('providerTools', next, { shouldDirty: true, shouldValidate: true })
                }
                disabled={locked('providerTools')}
              />

              <div className="grid gap-2">
                <Label htmlFor="monthlyBudgetUsd">
                  Monthly budget (USD){' '}
                  <FieldHelp title="Hard spend cap">
                    Hard spend cap for this agent, in USD. When month-to-date spend reaches the cap,
                    new chats are rejected with a friendly &ldquo;budget exhausted&rdquo; message
                    until the calendar month rolls over or you raise the limit. Actual cost varies
                    significantly by model — check the Costs page for per-model pricing. Leave blank
                    to disable the cap.
                  </FieldHelp>
                </Label>
                <Input
                  id="monthlyBudgetUsd"
                  type="number"
                  step="0.01"
                  {...register('monthlyBudgetUsd', {
                    setValueAs: (v: string | number) =>
                      v === '' || v === null || v === undefined ? undefined : Number(v),
                  })}
                />
                {errors.monthlyBudgetUsd && (
                  <p className="text-destructive text-xs">{errors.monthlyBudgetUsd.message}</p>
                )}
              </div>

              <div className="grid gap-2">
                <Label htmlFor="maxCostPerTurnUsd">
                  Per-turn cost cap (USD){' '}
                  <FieldHelp title="Runaway-loop guard">{tEn('perTurnHelp')}</FieldHelp>
                </Label>
                <Input
                  id="maxCostPerTurnUsd"
                  type="number"
                  step="0.01"
                  {...register('maxCostPerTurnUsd', {
                    setValueAs: (v: string | number) =>
                      v === '' || v === null || v === undefined ? null : Number(v),
                  })}
                />
                {errors.maxCostPerTurnUsd && (
                  <p className="text-destructive text-xs">{errors.maxCostPerTurnUsd.message}</p>
                )}
              </div>

              <div className="grid gap-2">
                <Label htmlFor="rateLimitRpm">
                  Rate limit (RPM){' '}
                  <FieldHelp title="Per-user request throttle">
                    Maximum requests per minute each user can send to this specific agent. Limits
                    are tracked per user per agent — a user&apos;s activity on one agent does not
                    affect their limit on another. Leave blank to use the global default.
                  </FieldHelp>
                </Label>
                <Input
                  id="rateLimitRpm"
                  type="number"
                  placeholder="Use global default"
                  {...register('rateLimitRpm', {
                    setValueAs: (v: string | number) =>
                      v === '' || v === null || v === undefined ? null : Number(v),
                  })}
                />
                {errors.rateLimitRpm && (
                  <p className="text-destructive text-xs">{errors.rateLimitRpm.message}</p>
                )}
              </div>

              <div className="flex items-center justify-between rounded-lg border p-4">
                <div className="space-y-0.5">
                  <Label htmlFor="enableVoiceInput">
                    Enable voice input{' '}
                    <FieldHelp title="Speech-to-text">
                      When on, users see a microphone control in this agent&apos;s chat surfaces
                      (admin test panel and any embed widgets) and can record audio that&apos;s
                      transcribed before sending. Audio is forwarded to the configured
                      speech-to-text provider and discarded after transcription — only the
                      transcript is stored as a normal user message. Default: off.
                      <br />
                      <br />
                      <strong>Requirements:</strong>
                      <ul className="mt-1 list-disc pl-4">
                        <li>
                          The platform-wide switch at{' '}
                          <strong>
                            Admin → Orchestration → Settings → Voice input globally enabled
                          </strong>{' '}
                          must be on.
                        </li>
                        <li>
                          An audio-capable model row in the provider-models matrix (
                          <code>capability: audio</code>) — Whisper-1 ships in the default seed.
                        </li>
                        <li>
                          The audio default model under{' '}
                          <strong>Admin → Orchestration → Settings → Default models → Audio</strong>{' '}
                          pins which row <code>getAudioProvider()</code> selects at runtime. If
                          unset, the matrix falls back to the first audio-capable row by{' '}
                          <code>isDefault</code> /<code>createdAt</code>.
                        </li>
                      </ul>
                    </FieldHelp>
                  </Label>
                  <p className="text-muted-foreground text-sm">
                    Lets users speak instead of typing. Requires an audio-capable provider to be
                    configured.
                  </p>
                </div>
                <Switch
                  id="enableVoiceInput"
                  checked={currentVoiceInput}
                  disabled={locked('enableVoiceInput')}
                  onCheckedChange={(v) => setValue('enableVoiceInput', v, { shouldDirty: true })}
                />
              </div>

              <div className="flex items-center justify-between rounded-lg border p-4">
                <div className="space-y-0.5">
                  <Label htmlFor="enableImageInput">
                    Enable image input{' '}
                    <FieldHelp title="Image attachments on chat">
                      When on, users see a paperclip control in this agent&apos;s chat surfaces
                      (admin test panel and any embed widgets) and can attach images (JPEG, PNG,
                      WebP, GIF) to their message. Images are forwarded to the LLM as multimodal
                      parts and discarded after the turn — bytes are not persisted. Default: off.
                      <br />
                      <br />
                      <strong>Requirements:</strong>
                      <ul className="mt-1 list-disc pl-4">
                        <li>
                          The platform-wide switch at{' '}
                          <strong>
                            Admin → Orchestration → Settings → Image input globally enabled
                          </strong>{' '}
                          must be on.
                        </li>
                        <li>
                          The agent&apos;s resolved chat model must carry the <code>vision</code>{' '}
                          capability. Open the provider-models matrix to see which seeded rows
                          qualify — models without the capability return{' '}
                          <code>IMAGE_NOT_SUPPORTED</code> at send time.
                        </li>
                        <li>
                          Per-attachment cap: ~5 MB. Per-turn combined cap: ~25 MB. Max 10
                          attachments.
                        </li>
                      </ul>
                    </FieldHelp>
                  </Label>
                  <p className="text-muted-foreground text-sm">
                    {supportsVision ? (
                      <>Lets users attach images to a turn. Requires a vision-capable model.</>
                    ) : (
                      <>
                        The current model doesn&apos;t support image input. Switch to a{' '}
                        <code>vision</code>-capable model in the Model tab to enable.
                      </>
                    )}
                  </p>
                </div>
                <Switch
                  id="enableImageInput"
                  checked={currentImageInput}
                  disabled={locked('enableImageInput') || !supportsVision}
                  onCheckedChange={(v) => setValue('enableImageInput', v, { shouldDirty: true })}
                />
              </div>

              <div className="flex items-center justify-between rounded-lg border p-4">
                <div className="space-y-0.5">
                  <Label htmlFor="enableDocumentInput">
                    Enable document (PDF) input{' '}
                    <FieldHelp title="PDF attachments on chat">
                      When on, users can attach PDFs to a chat turn alongside images. PDFs are sent
                      to the LLM as native document parts (no pre-extraction). Bytes are not
                      persisted. Default: off.
                      <br />
                      <br />
                      <strong>Requirements:</strong>
                      <ul className="mt-1 list-disc pl-4">
                        <li>
                          The platform-wide switch at{' '}
                          <strong>
                            Admin → Orchestration → Settings → Document input globally enabled
                          </strong>{' '}
                          must be on.
                        </li>
                        <li>
                          The agent&apos;s resolved chat model must carry the <code>documents</code>{' '}
                          capability. Open the provider-models matrix to see which seeded rows
                          qualify — models without the capability return{' '}
                          <code>PDF_NOT_SUPPORTED</code>
                          at send time.
                        </li>
                        <li>
                          Per-attachment cap: ~5 MB. Counts against the same per-turn 25 MB combined
                          cap as images.
                        </li>
                      </ul>
                    </FieldHelp>
                  </Label>
                  <p className="text-muted-foreground text-sm">
                    {supportsDocuments ? (
                      <>
                        Lets users attach PDFs to a turn. Requires a model with the{' '}
                        <code>documents</code> capability.
                      </>
                    ) : (
                      <>
                        The current model doesn&apos;t support PDF input. Switch to a model with the{' '}
                        <code>documents</code> capability in the Model tab to enable.
                      </>
                    )}
                  </p>
                </div>
                <Switch
                  id="enableDocumentInput"
                  checked={currentDocumentInput}
                  disabled={locked('enableDocumentInput') || !supportsDocuments}
                  onCheckedChange={(v) => setValue('enableDocumentInput', v, { shouldDirty: true })}
                />
              </div>

              {/* Only where it can matter: an agent that takes no attachments sends
                  none unchecked. Hidden, its value is kept (§129 t-1259). */}
              {(currentImageInput || currentDocumentInput) && (
                <div className="flex items-center justify-between rounded-lg border p-4">
                  <div className="space-y-0.5">
                    <Label htmlFor="sendUncheckedAttachments">
                      {tEn('sendUncheckedLabel')}{' '}
                      <FieldHelp title={tEn('sendUncheckedHelpTitle')} contentClassName="sm:w-96">
                        {tEn('sendUncheckedHelpOff')}
                        <br />
                        <br />
                        {tEn('sendUncheckedHelpOn')}
                        <br />
                        <br />
                        {tEn('sendUncheckedHelpModes')}
                      </FieldHelp>
                    </Label>
                    <p className="text-muted-foreground text-sm">
                      {tEn('sendUncheckedDescription')}
                    </p>
                  </div>
                  <Switch
                    id="sendUncheckedAttachments"
                    checked={currentSendUnchecked}
                    disabled={locked('sendUncheckedAttachments')}
                    onCheckedChange={(v) =>
                      setValue('sendUncheckedAttachments', v, { shouldDirty: true })
                    }
                  />
                </div>
              )}

              <div className="grid gap-2">
                <Label htmlFor="maxHistoryTokens">
                  Max history tokens{' '}
                  <FieldHelp title="Context window override">
                    Override the context window budget used when building the prompt. The system
                    fits as much conversation history as possible after reserving space for
                    instructions and the current message. Lower values reduce cost; higher values
                    let the agent remember more. Leave blank to use the model&apos;s full context
                    window.
                    <br />
                    <br />
                    Token counts are computed with a provider-aware tokeniser — exact for OpenAI
                    (gpt-4o, gpt-4, etc.) and a calibrated approximation for Anthropic, Gemini, and
                    Llama-family models. Estimates lean conservative, so the agent may drop a
                    slightly older message rather than risk overflowing the model&apos;s window.
                  </FieldHelp>
                </Label>
                <Input
                  id="maxHistoryTokens"
                  type="number"
                  disabled={locked('maxHistoryTokens')}
                  placeholder="Use model default"
                  {...register('maxHistoryTokens', {
                    setValueAs: (v: string | number) =>
                      v === '' || v === null || v === undefined ? null : Number(v),
                  })}
                />
                {errors.maxHistoryTokens && (
                  <p className="text-destructive text-xs">{errors.maxHistoryTokens.message}</p>
                )}
              </div>

              <div className="grid gap-2">
                <Label htmlFor="maxHistoryMessages">
                  Memory length (messages){' '}
                  <FieldHelp title="Behavioural memory length">
                    How many prior messages this agent remembers verbatim per turn. Older messages
                    get rolled into a rolling summary that&apos;s persisted on the conversation row,
                    so older context survives even when dropped from the live history — just in
                    compressed form. Leave blank to use the platform default (50). At most{' '}
                    {HISTORY_LOAD_LIMIT} messages are read per turn, so verbatim memory never
                    exceeds that however high this is set; the rolling summary covers everything
                    before it.
                    <br />
                    <br />
                    Lower this for stateless or single-turn agents (e.g. classifiers, summarisers);
                    use
                    <code className="font-mono"> 0</code> for &ldquo;no verbatim history at
                    all&rdquo;. Raise it for support concierges that benefit from a long memory.
                    Distinct from
                    <em> Max history tokens</em> above: that knob protects the model&apos;s context
                    window; this one controls cost and behaviour even when the window has plenty of
                    room.
                  </FieldHelp>
                </Label>
                <Input
                  id="maxHistoryMessages"
                  type="number"
                  disabled={locked('maxHistoryMessages')}
                  min={0}
                  max={500}
                  placeholder="Use platform default (50)"
                  {...register('maxHistoryMessages', {
                    setValueAs: (v: string | number) =>
                      v === '' || v === null || v === undefined ? null : Number(v),
                  })}
                />
                {errors.maxHistoryMessages && (
                  <p className="text-destructive text-xs">{errors.maxHistoryMessages.message}</p>
                )}
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="grid gap-2 rounded-md border p-3">
                  <Label htmlFor="inputGuardMode">
                    Input guard{' '}
                    <FieldHelp title="Prompt injection protection">
                      Controls how the agent handles suspected prompt injection in user messages.
                      &ldquo;Log only&rdquo; silently logs, &ldquo;Warn&rdquo; shows a warning in
                      the chat, &ldquo;Block&rdquo; rejects the message. Leave on &ldquo;Use global
                      default&rdquo; to inherit the platform-wide setting.
                    </FieldHelp>
                  </Label>
                  <Select
                    value={currentInputGuard ?? '__global__'}
                    disabled={locked('inputGuardMode')}
                    onValueChange={(v) =>
                      setValue(
                        'inputGuardMode',
                        v === '__global__'
                          ? null
                          : (v as 'log_only' | 'warn_and_continue' | 'block'),
                        {
                          shouldValidate: true,
                        }
                      )
                    }
                  >
                    <SelectTrigger id="inputGuardMode">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__global__">Use global default</SelectItem>
                      <SelectItem value="log_only">Log only</SelectItem>
                      <SelectItem value="warn_and_continue">Warn and continue</SelectItem>
                      <SelectItem value="block">Block</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="grid gap-2 rounded-md border p-3">
                  <Label htmlFor="outputGuardMode">
                    Output guard{' '}
                    <FieldHelp title="Response content filtering">
                      Controls how the agent handles flagged content in its own responses
                      (off-topic, PII, brand-voice violations). Same modes as the input guard. Leave
                      on &ldquo;Use global default&rdquo; to inherit the platform-wide setting.
                    </FieldHelp>
                  </Label>
                  <Select
                    value={currentOutputGuard ?? '__global__'}
                    disabled={locked('outputGuardMode')}
                    onValueChange={(v) =>
                      setValue(
                        'outputGuardMode',
                        v === '__global__'
                          ? null
                          : (v as 'log_only' | 'warn_and_continue' | 'block'),
                        {
                          shouldValidate: true,
                        }
                      )
                    }
                  >
                    <SelectTrigger id="outputGuardMode">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__global__">Use global default</SelectItem>
                      <SelectItem value="log_only">Log only</SelectItem>
                      <SelectItem value="warn_and_continue">Warn and continue</SelectItem>
                      <SelectItem value="block">Block</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="grid gap-2 rounded-md border p-3">
                  <Label htmlFor="citationGuardMode">
                    Citation guard{' '}
                    <FieldHelp title="Citation hygiene">
                      Validates that responses grounded in retrieved knowledge include the{' '}
                      <code>[N]</code> markers that align to the citation envelope. Flags
                      under-citation (sources retrieved but none cited) and hallucinated markers (a
                      marker referenced that no source produced). Leave on &ldquo;Use global
                      default&rdquo; to inherit the platform-wide setting.
                    </FieldHelp>
                  </Label>
                  <Select
                    value={currentCitationGuard ?? '__global__'}
                    disabled={locked('citationGuardMode')}
                    onValueChange={(v) =>
                      setValue(
                        'citationGuardMode',
                        v === '__global__'
                          ? null
                          : (v as 'log_only' | 'warn_and_continue' | 'block'),
                        {
                          shouldValidate: true,
                        }
                      )
                    }
                  >
                    <SelectTrigger id="citationGuardMode">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__global__">Use global default</SelectItem>
                      <SelectItem value="log_only">Log only</SelectItem>
                      <SelectItem value="warn_and_continue">Warn and continue</SelectItem>
                      <SelectItem value="block">Block</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="grid gap-2 rounded-md border p-3">
                  <Label htmlFor="privacyMode">
                    LLM privacy mode{' '}
                    <FieldHelp title="LLM privacy mode">{tEn('privacyHelp')}</FieldHelp>
                  </Label>
                  <Select
                    value={
                      storedPrivacyModeUnknown && !privacyModeChosen
                        ? '__unknown__'
                        : (currentPrivacyMode ?? '__global__')
                    }
                    disabled={locked('privacyMode')}
                    onValueChange={(v) => {
                      // Any choice, "the install's mode" included, replaces a
                      // stored mode the select cannot show.
                      setPrivacyModeChosen(true);
                      setValue('privacyMode', isTighteningMode(v) ? v : null, {
                        shouldValidate: true,
                      });
                    }}
                  >
                    <SelectTrigger id="privacyMode">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {storedPrivacyModeUnknown && !privacyModeChosen && (
                        <SelectItem value="__unknown__" disabled>
                          Not a mode this version knows (calls refused)
                        </SelectItem>
                      )}
                      <SelectItem value="__global__">Use the install&apos;s mode</SelectItem>
                      {PRIVACY_TIGHTENING_MODES.map((mode) => (
                        <SelectItem key={mode} value={mode}>
                          {PRIVACY_MODE_LABELS[mode]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {storedPrivacyModeUnknown && !privacyModeChosen && (
                    <p
                      className="text-tone-warning-foreground text-xs"
                      data-testid="privacy-mode-unknown"
                    >
                      The stored mode is not one this version knows, so every call this agent makes
                      is refused. Saving keeps it until you choose a mode here.
                    </p>
                  )}
                </div>

                {CONFIDENTIAL_FIELDS.map((field) => (
                  <div key={field} className="grid gap-2 rounded-md border p-3">
                    <Label htmlFor={field}>
                      {CONFIDENTIAL_FIELD_TEXT[field].label}{' '}
                      <FieldHelp title={CONFIDENTIAL_FIELD_TEXT[field].label}>
                        <p>{CONFIDENTIAL_FIELD_TEXT[field].help}</p>
                        <p className="mt-2">
                          Where this agent may send a message that holds it. It can only make the
                          install&apos;s setting (Settings &rarr; LLM privacy) stricter.
                          &ldquo;Trusted or local providers only&rdquo; sends it to a provider
                          ticked &ldquo;Trusted with confidential content&rdquo;, or a local one;
                          anywhere else the message is refused. Confidential content is spotted by a
                          phrase list, which catches what is said outright and misses what is only
                          implied: an agent whose whole job is this kind of content belongs on a
                          local or trusted provider from the start. Leave on &ldquo;Use the
                          install&apos;s setting&rdquo; to inherit it.
                        </p>
                      </FieldHelp>
                    </Label>
                    <Select
                      value={
                        confidentialUnknown(field) ? '__unknown__' : (watch(field) ?? '__global__')
                      }
                      disabled={locked(field)}
                      onValueChange={(v) => {
                        setConfidentialChosen((prev) => new Set(prev).add(field));
                        setValue(field, isConfidentialTighteningPolicy(v) ? v : null, {
                          shouldValidate: true,
                        });
                      }}
                    >
                      <SelectTrigger id={field}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {confidentialUnknown(field) && (
                          <SelectItem value="__unknown__" disabled>
                            Not a setting this version knows (calls refused)
                          </SelectItem>
                        )}
                        <SelectItem value="__global__">Use the install&apos;s setting</SelectItem>
                        {CONFIDENTIAL_TIGHTENING_POLICIES.map((policy) => (
                          <SelectItem key={policy} value={policy}>
                            {CONFIDENTIAL_POLICY_LABELS[policy]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                ))}
              </div>

              <AgentTestCard providerId={currentProviderId} model={currentModel || null} />
            </div>
          </SectionCard>
        </TabsContent>

        {/* ================= TAB 3 — INSTRUCTIONS ================= */}
        <TabsContent value="instructions" className="pt-4">
          <SectionCard as="div">
            <div className="space-y-6">
              {/* Runtime-built prompt — advisory honesty flag (issue #304). When
              set, the instruction fields below and the effective-prompt
              preview do not reflect what the live model receives, because the
              prompt is assembled in application code per call (the capability
              pattern). Behaviour-neutral: the runtime never reads this flag. */}
              <div className="grid gap-2">
                <div className="flex items-center gap-2">
                  <Checkbox
                    id="runtimePromptManaged"
                    checked={currentRuntimePromptManaged}
                    disabled={locked('runtimePromptManaged')}
                    onCheckedChange={(v) => {
                      const next = v === true;
                      setValue('runtimePromptManaged', next, { shouldDirty: true });
                      // Clear the note when turning the flag off so a stale note
                      // isn't persisted (and silently resurrected) against an agent
                      // that no longer claims a runtime-built prompt.
                      if (!next) setValue('runtimePromptNote', null, { shouldDirty: true });
                    }}
                  />
                  <Label htmlFor="runtimePromptManaged" className="font-normal">
                    Prompt is built at runtime (stored instructions not sent to the model){' '}
                    <FieldHelp title="For agents dispatched by code, not by their stored prompt">
                      Tick this when the agent is dispatched for its provider/model binding only and
                      its system prompt is assembled in application code per call — the capability
                      pattern, where a capability <code>extends BaseCapability</code> and builds its
                      prompt from live runtime data. When set, the persona, system instructions,
                      guardrails, and brand voice below are <strong>not</strong> sent to the model,
                      and the effective prompt preview is re-labelled to say so. This is an advisory
                      marker only — it does not change what the runtime does.
                    </FieldHelp>
                  </Label>
                </div>
                {currentRuntimePromptManaged && (
                  <>
                    <div className="border-tone-warning-foreground/50 bg-tone-warning text-tone-warning-foreground flex items-start gap-2 rounded-md border p-3 text-sm">
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                      <span>
                        This agent&apos;s prompt is built in application code. The persona, system
                        instructions, guardrails, and brand voice on this tab are{' '}
                        <strong>not sent to the model</strong> — editing them changes nothing at
                        runtime. The &ldquo;Effective prompt preview&rdquo; below shows the stored
                        fields, not what the LLM actually receives.
                      </span>
                    </div>
                    <Textarea
                      id="runtimePromptNote"
                      rows={2}
                      disabled={locked('runtimePromptNote')}
                      placeholder="Optional: where is the real prompt built? e.g. lib/questionnaire/extractor-capability.ts"
                      {...register('runtimePromptNote', {
                        setValueAs: (v: string) => (v === '' ? null : v),
                      })}
                    />
                    {errors.runtimePromptNote && (
                      <p className="text-destructive text-xs">{errors.runtimePromptNote.message}</p>
                    )}
                  </>
                )}
              </div>

              {/* Persona — inheritable */}
              <div className="grid gap-2">
                <Label htmlFor="persona">
                  Persona{' '}
                  <FieldHelp title="Who the agent is">
                    Identity, role, perspective, backstory. Goes into the LLM&apos;s system message
                    under a <code>[Persona]</code> header before the instructions below. Inheritable
                    from the selected profile — leave blank to inherit, or populate to override (or
                    append, see the checkbox).
                  </FieldHelp>
                </Label>
                {selectedProfile?.persona && !currentPersona && (
                  <p className="text-muted-foreground text-xs">
                    Inheriting from profile &ldquo;{selectedProfile.name}&rdquo;.
                  </p>
                )}
                <Textarea
                  id="persona"
                  rows={5}
                  disabled={locked('persona')}
                  placeholder={
                    selectedProfile?.persona
                      ? `Profile says: ${selectedProfile.persona.slice(0, 80)}${selectedProfile.persona.length > 80 ? '…' : ''}`
                      : 'You are Sky, a calm senior support specialist...'
                  }
                  {...register('persona', { setValueAs: (v: string) => (v === '' ? null : v) })}
                />
                {selectedProfile && currentPersona && (
                  <div className="text-muted-foreground flex items-center gap-2 text-xs">
                    <Checkbox
                      id="personaAppend"
                      checked={currentPersonaMode === 'append'}
                      disabled={locked('personaMode')}
                      onCheckedChange={(v) =>
                        setValue('personaMode', v ? 'append' : 'override', { shouldDirty: true })
                      }
                    />
                    <Label
                      htmlFor="personaAppend"
                      className="text-muted-foreground text-xs font-normal"
                    >
                      Append to profile (otherwise this overrides the profile&apos;s persona)
                    </Label>
                  </div>
                )}
                {errors.persona && (
                  <p className="text-destructive text-xs">{errors.persona.message}</p>
                )}
              </div>

              {/* System instructions — never inherited */}
              <div className="grid gap-2">
                <Label htmlFor="systemInstructions">
                  System instructions{' '}
                  <FieldHelp title="What the agent does">
                    The task description — what this agent is for, what it should and shouldn&apos;t
                    do, formatting rules. Always agent-specific, never inherited from a profile.
                    Every save snapshots the previous value to the version history below for compare
                    and rollback.
                  </FieldHelp>
                </Label>
                <Textarea
                  id="systemInstructions"
                  rows={16}
                  disabled={locked('systemInstructions')}
                  {...register('systemInstructions')}
                  className="font-mono text-xs"
                />
                <div className="text-muted-foreground flex justify-between text-xs">
                  <span>
                    {errors.systemInstructions ? (
                      <span className="text-destructive">{errors.systemInstructions.message}</span>
                    ) : locked('systemInstructions') ? (
                      'Set by the platform.'
                    ) : (
                      'Changes are saved when you click Save changes.'
                    )}
                  </span>
                  <span>{currentInstructions.length.toLocaleString()} characters</span>
                </div>
              </div>

              {/* Guardrails — inheritable */}
              <div className="grid gap-2">
                <Label htmlFor="guardrails">
                  Guardrails{' '}
                  <FieldHelp title="What the agent must not do">
                    Refusals, escalation triggers, topic boundaries. Goes into the system message
                    under a <code>[Guardrails]</code> header after the instructions. Inheritable
                    from the selected profile. For hard enforcement use the workflow guard step —
                    this is in-prompt steering.
                  </FieldHelp>
                </Label>
                {selectedProfile?.guardrails && !currentGuardrails && (
                  <p className="text-muted-foreground text-xs">
                    Inheriting from profile &ldquo;{selectedProfile.name}&rdquo;.
                  </p>
                )}
                <Textarea
                  id="guardrails"
                  rows={4}
                  disabled={locked('guardrails')}
                  placeholder={
                    selectedProfile?.guardrails
                      ? `Profile says: ${selectedProfile.guardrails.slice(0, 80)}${selectedProfile.guardrails.length > 80 ? '…' : ''}`
                      : 'Never give medical or legal advice...'
                  }
                  {...register('guardrails', { setValueAs: (v: string) => (v === '' ? null : v) })}
                />
                {selectedProfile && currentGuardrails && (
                  <div className="text-muted-foreground flex items-center gap-2 text-xs">
                    <Checkbox
                      id="guardrailsAppend"
                      checked={currentGuardrailsMode === 'append'}
                      disabled={locked('guardrailsMode')}
                      onCheckedChange={(v) =>
                        setValue('guardrailsMode', v ? 'append' : 'override', { shouldDirty: true })
                      }
                    />
                    <Label
                      htmlFor="guardrailsAppend"
                      className="text-muted-foreground text-xs font-normal"
                    >
                      Append to profile (otherwise this overrides the profile&apos;s guardrails)
                    </Label>
                  </div>
                )}
                {errors.guardrails && (
                  <p className="text-destructive text-xs">{errors.guardrails.message}</p>
                )}
              </div>

              {/* Brand voice — inheritable */}
              <div className="grid gap-2">
                <Label htmlFor="brandVoiceInstructions">
                  Brand voice{' '}
                  <FieldHelp title="How the agent should sound">
                    Tone, register, style — short rules. Goes into the system message under a{' '}
                    <code>[Brand Voice]</code> header as the final section. Inheritable from the
                    selected profile.
                  </FieldHelp>
                </Label>
                {selectedProfile?.brandVoiceInstructions && !currentVoice && (
                  <p className="text-muted-foreground text-xs">
                    Inheriting from profile &ldquo;{selectedProfile.name}&rdquo;.
                  </p>
                )}
                <Textarea
                  id="brandVoiceInstructions"
                  rows={4}
                  disabled={locked('brandVoiceInstructions')}
                  placeholder={
                    selectedProfile?.brandVoiceInstructions
                      ? `Profile says: ${selectedProfile.brandVoiceInstructions.slice(0, 80)}${selectedProfile.brandVoiceInstructions.length > 80 ? '…' : ''}`
                      : 'e.g. Use a friendly, professional tone. Avoid jargon.'
                  }
                  {...register('brandVoiceInstructions', {
                    setValueAs: (v: string) => (v === '' ? null : v),
                  })}
                />
                {selectedProfile && currentVoice && (
                  <div className="text-muted-foreground flex items-center gap-2 text-xs">
                    <Checkbox
                      id="voiceAppend"
                      checked={currentVoiceMode === 'append'}
                      disabled={locked('voiceMode')}
                      onCheckedChange={(v) =>
                        setValue('voiceMode', v ? 'append' : 'override', { shouldDirty: true })
                      }
                    />
                    <Label
                      htmlFor="voiceAppend"
                      className="text-muted-foreground text-xs font-normal"
                    >
                      Append to profile (otherwise this overrides the profile&apos;s brand voice)
                    </Label>
                  </div>
                )}
                {errors.brandVoiceInstructions && (
                  <p className="text-destructive text-xs">
                    {errors.brandVoiceInstructions.message}
                  </p>
                )}
              </div>

              {/* Effective prompt preview — live merge of agent + profile */}
              <EffectivePromptPreview
                resolved={effectivePrompt}
                profile={selectedProfile}
                runtimePromptManaged={currentRuntimePromptManaged}
              />

              <KnowledgeAccessSection
                mode={watch('knowledgeAccessMode')}
                tagIds={watch('knowledgeTagIds')}
                documentIds={watch('knowledgeDocumentIds')}
                agentId={agent?.id}
                disabled={locked('knowledgeAccessMode')}
                onModeChange={(next) =>
                  setValue('knowledgeAccessMode', next, { shouldDirty: true })
                }
                onTagsChange={(next) => setValue('knowledgeTagIds', next, { shouldDirty: true })}
                onDocumentsChange={(next) =>
                  setValue('knowledgeDocumentIds', next, { shouldDirty: true })
                }
              />

              <div className="grid gap-2">
                <Label htmlFor="knowledgeRetrievalMode">
                  Knowledge retrieval{' '}
                  <FieldHelp title="When the agent searches its knowledge base">
                    Controls when a knowledge base search is forced.
                    <br />
                    <br />
                    <strong>Model decides</strong> — the agent searches only when it judges the
                    question needs it (default).
                    <br />
                    <br />
                    <strong>Force on first message</strong> — search on the first message of each
                    conversation, then let the agent decide.
                    <br />
                    <br />
                    <strong>Force on every message</strong> — search before answering every message.
                    <br />
                    <br />
                    <strong>Force on keywords</strong> — search whenever the message contains a
                    trigger word from the list below.
                    <br />
                    <br />
                    Forcing has no effect unless the Search Knowledge Base capability is enabled for
                    this agent on the Capabilities tab.
                  </FieldHelp>
                </Label>
                <Select
                  value={watch('knowledgeRetrievalMode')}
                  disabled={locked('knowledgeRetrievalMode')}
                  onValueChange={(v) =>
                    setValue(
                      'knowledgeRetrievalMode',
                      v as AgentFormData['knowledgeRetrievalMode'],
                      {
                        shouldDirty: true,
                      }
                    )
                  }
                >
                  <SelectTrigger id="knowledgeRetrievalMode">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="model">Model decides (default)</SelectItem>
                    <SelectItem value="first_turn">Force on first message</SelectItem>
                    <SelectItem value="every_turn">Force on every message</SelectItem>
                    <SelectItem value="keywords">Force on keywords</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {currentRetrievalMode === 'keywords' && (
                <div className="grid gap-2">
                  <Label htmlFor="knowledgeTriggerKeywords">
                    Trigger keywords{' '}
                    <FieldHelp title="Words that force a knowledge base search">
                      Comma-separated words or phrases. When a user message contains any of them
                      (matched whole-word, case-insensitive), the agent must search the knowledge
                      base before replying. For example: &ldquo;refund, warranty, returns&rdquo;.
                    </FieldHelp>
                  </Label>
                  <Input
                    id="knowledgeTriggerKeywords"
                    placeholder="e.g. refund, warranty, returns"
                    {...register('knowledgeTriggerKeywords')}
                    disabled={locked('knowledgeTriggerKeywords')}
                  />
                  {errors.knowledgeTriggerKeywords && (
                    <p className="text-destructive text-xs">
                      {errors.knowledgeTriggerKeywords.message}
                    </p>
                  )}
                </div>
              )}

              <div className="grid gap-2">
                <Label htmlFor="topicBoundaries">
                  Topic boundaries{' '}
                  <FieldHelp title="Forbidden topics for output guard">
                    Comma-separated list of topics the agent should not discuss. The output guard
                    checks responses against these boundaries and takes action based on the guard
                    mode (log, warn, or block). For example: &ldquo;competitor pricing, legal
                    advice, medical&rdquo;.
                  </FieldHelp>
                </Label>
                <Input
                  id="topicBoundaries"
                  placeholder="e.g. competitor pricing, legal advice, medical"
                  {...register('topicBoundaries')}
                  disabled={locked('topicBoundaries')}
                />
              </div>

              {isEdit && agent && (
                <InstructionsHistoryPanel
                  agentId={agent.id}
                  readOnly={locked('systemInstructions')}
                  onReverted={() => {
                    // Revert mutates the server-side instructions; re-pull the
                    // fresh agent into the form so the textarea reflects reality.
                    void (async () => {
                      try {
                        const fresh = await apiClient.get<AiAgent>(
                          API.ADMIN.ORCHESTRATION.agentById(agent.id)
                        );
                        setValue('systemInstructions', fresh.systemInstructions, {
                          shouldValidate: true,
                        });
                      } catch {
                        // Silent — the panel already shows its own error state.
                      }
                    })();
                  }}
                />
              )}
            </div>
          </SectionCard>
        </TabsContent>

        {/* ================= TAB 4 — CAPABILITIES ================= */}
        <TabsContent value="capabilities" className="pt-4">
          <SectionCard as="div">
            {isEdit && agent ? (
              <AgentCapabilitiesTab
                agentId={agent.id}
                bindingsLocked={platformAgent?.bindingsLocked ?? false}
              />
            ) : (
              <div className="text-muted-foreground space-y-2 rounded-md border p-6 text-sm leading-relaxed">
                <p>
                  <strong className="text-foreground">Capabilities</strong> are tools the agent can
                  call mid-conversation — e.g. search a knowledge base, look up an order, send an
                  email, hit an external API. The model picks them up automatically when a
                  user&apos;s message needs one.
                </p>
                <p>
                  Save the agent first, then come back to this tab to attach capabilities from the
                  catalogue.
                </p>
              </div>
            )}
          </SectionCard>
        </TabsContent>

        {/* ================= TAB 5 — INVITE TOKENS ================= */}
        <TabsContent value="invite-tokens" className="pt-4">
          <SectionCard as="div">
            {isEdit && agent && currentVisibility === 'invite_only' ? (
              <AgentInviteTokensTab agentId={agent.id} />
            ) : (
              <div className="rounded-md border p-6 text-center text-sm">
                <p className="text-muted-foreground">
                  {!isEdit
                    ? 'Save the agent first, then manage invite tokens.'
                    : 'Set visibility to "Invite only" to manage tokens.'}
                </p>
              </div>
            )}
          </SectionCard>
        </TabsContent>

        {/* ================= TAB 6 — VERSIONS ================= */}
        <TabsContent value="versions" className="pt-4">
          <SectionCard as="div">
            {isEdit && agent ? (
              <AgentVersionHistoryTab
                agentId={agent.id}
                platformTunableFields={platformAgent?.tunableFields ?? null}
                bindingFollowsPlatform={platformAgent?.bindingFollowsPlatform === true}
                onRestored={() => {
                  // Re-pull the fresh agent into the form after a version restore.
                  void (async () => {
                    try {
                      const fresh = await apiClient.get<AgentWithGrants>(
                        API.ADMIN.ORCHESTRATION.agentById(agent.id)
                      );
                      const modelParams = toModelParamsValue(fresh);
                      reset({
                        name: fresh.name,
                        slug: fresh.slug,
                        description: fresh.description,
                        systemInstructions: fresh.systemInstructions,
                        // Same chain as `initialProvider` / `initialModel` at
                        // mount. A restore returns the ROW's values, and a
                        // system-seeded agent's row holds '' — the
                        // dynamic-resolution contract. Writing that raw blanked
                        // the Select, fired the "no provider could be resolved"
                        // hint (false: resolution had just succeeded on this very
                        // page), and then `onInvalid` blocked the save until the
                        // operator pinned a provider onto an agent designed to
                        // resolve one per turn. That is this PR's own defect
                        // reached from the other direction.
                        provider: fresh.provider || (effectiveDefaults?.provider ?? ''),
                        model: fresh.model || (effectiveDefaults?.model ?? ''),
                        temperature: fresh.temperature,
                        maxTokens: fresh.maxTokens,
                        reasoningEffort: toReasoningEffortFormValue(fresh.reasoningEffort),
                        // Named, not spread: the reset-parity test reads these keys
                        // from the source.
                        stopSequences: modelParams.stopSequences,
                        topP: modelParams.topP,
                        verbosity: modelParams.verbosity,
                        parallelToolCalls: modelParams.parallelToolCalls,
                        serviceTier: modelParams.serviceTier,
                        providerTools: narrowProviderTools(fresh.providerTools) ?? null,
                        monthlyBudgetUsd: fresh.monthlyBudgetUsd ?? undefined,
                        maxCostPerTurnUsd: fresh.maxCostPerTurnUsd ?? null,
                        isActive: fresh.isActive,
                        inputGuardMode:
                          (fresh.inputGuardMode as AgentFormData['inputGuardMode']) ?? null,
                        outputGuardMode:
                          (fresh.outputGuardMode as AgentFormData['outputGuardMode']) ?? null,
                        citationGuardMode:
                          (fresh.citationGuardMode as AgentFormData['citationGuardMode']) ?? null,
                        privacyMode: isTighteningMode(fresh.privacyMode) ? fresh.privacyMode : null,
                        privacyConfidentialPersonal: isConfidentialTighteningPolicy(
                          fresh.privacyConfidentialPersonal
                        )
                          ? fresh.privacyConfidentialPersonal
                          : null,
                        privacyConfidentialCommercial: isConfidentialTighteningPolicy(
                          fresh.privacyConfidentialCommercial
                        )
                          ? fresh.privacyConfidentialCommercial
                          : null,
                        maxHistoryTokens: fresh.maxHistoryTokens ?? null,
                        maxHistoryMessages: fresh.maxHistoryMessages ?? null,
                        retentionDays: fresh.retentionDays ?? null,
                        visibility: (fresh.visibility as AgentFormData['visibility']) ?? 'internal',
                        rateLimitRpm: fresh.rateLimitRpm ?? null,
                        fallbackProviders: fresh.fallbackProviders ?? [],
                        knowledgeAccessMode:
                          (fresh.knowledgeAccessMode as 'full' | 'restricted' | undefined) ??
                          'full',
                        knowledgeRetrievalMode:
                          (fresh.knowledgeRetrievalMode as
                            AgentFormData['knowledgeRetrievalMode'] | undefined) ?? 'model',
                        knowledgeTriggerKeywords: fresh.knowledgeTriggerKeywords?.join(', ') ?? '',
                        knowledgeTagIds: fresh.grantedTagIds ?? [],
                        knowledgeDocumentIds: fresh.grantedDocumentIds ?? [],
                        topicBoundaries: fresh.topicBoundaries?.join(', ') ?? '',
                        brandVoiceInstructions: fresh.brandVoiceInstructions ?? null,
                        runtimePromptManaged: fresh.runtimePromptManaged ?? false,
                        runtimePromptNote: fresh.runtimePromptNote ?? null,
                        // `reset(values)` REPLACES form state wholesale, so any
                        // required field missing here becomes `undefined` and
                        // every later save fails the resolver. These ten used to
                        // be absent: seven are required enums/booleans, so a
                        // restore left the form permanently unsavable. It failed
                        // SILENTLY before `onInvalid` existed — the banner is
                        // what surfaced it, which is the whole argument for
                        // having one.
                        kind: fresh.kind ?? 'chat',
                        profileId: fresh.profileId ?? null,
                        persona: fresh.persona ?? null,
                        guardrails: fresh.guardrails ?? null,
                        personaMode: (fresh.personaMode as 'override' | 'append') ?? 'override',
                        voiceMode: (fresh.voiceMode as 'override' | 'append') ?? 'override',
                        guardrailsMode:
                          (fresh.guardrailsMode as 'override' | 'append') ?? 'override',
                        enableVoiceInput: fresh.enableVoiceInput ?? false,
                        enableImageInput: fresh.enableImageInput ?? false,
                        enableDocumentInput: fresh.enableDocumentInput ?? false,
                        sendUncheckedAttachments: fresh.sendUncheckedAttachments ?? false,
                      });
                      // The restored row's privacy mode is the stored one now.
                      setStoredPrivacyMode(fresh.privacyMode ?? null);
                      setPrivacyModeChosen(false);
                      setStoredConfidential({
                        privacyConfidentialPersonal: fresh.privacyConfidentialPersonal ?? null,
                        privacyConfidentialCommercial: fresh.privacyConfidentialCommercial ?? null,
                      });
                      setConfidentialChosen(new Set());
                      // MUST clear authorship. `reset` replaces the form values
                      // but not this state, so without it a provider the operator
                      // picked-but-did-not-save left `authored.provider` true
                      // while the reset put the PREVIEW back in the field — and
                      // the next save pinned the preview. That is precisely the
                      // defect this form exists to prevent, arriving through the
                      // restore path.
                      setAuthored({ provider: false, model: false });
                      // A restore can change the provider and fallbacks, so the
                      // server page re-derives the stranded-provider banner and
                      // the held set, as after a save (§120 t-745).
                      router.refresh();
                    } catch {
                      // Silent — the version tab already shows its own error state.
                    }
                  })();
                }}
              />
            ) : (
              <div className="rounded-md border p-6 text-center text-sm">
                <p className="text-muted-foreground">
                  Save the agent first to view version history.
                </p>
              </div>
            )}
          </SectionCard>
        </TabsContent>

        {/* ================= TAB 7 — TEST ================= */}
        <TabsContent value="test" className="pt-4">
          <SectionCard as="div">
            {isEdit && agent ? (
              <ChatInterface
                agentSlug={agent.slug}
                agentId={agent.id}
                voiceInputEnabled={currentVoiceInput}
                imageInputEnabled={currentImageInput}
                documentInputEnabled={currentDocumentInput}
                showClearButton
                persistenceKey={`agent-test-chat:${agent.id}`}
                // Internal test surface — surface tool-call diagnostics
                // so the author can see exactly which capabilities the
                // model invoked and inspect their arguments.
                showInlineTrace
                className="h-[500px]"
              />
            ) : (
              <div className="rounded-md border p-6 text-center text-sm">
                <p className="text-muted-foreground">Save the agent first to test a chat.</p>
              </div>
            )}
          </SectionCard>
        </TabsContent>

        {/* ================= TAB 8 — EMBED ================= */}
        <TabsContent value="embed" className="pt-4">
          <SectionCard as="div">
            {isEdit && agent ? (
              <EmbedConfigPanel
                agentId={agent.id}
                appUrl={process.env.NEXT_PUBLIC_APP_URL ?? ''}
                appearanceLocked={locked('widgetConfig')}
              />
            ) : (
              <div className="text-muted-foreground space-y-2 rounded-md border p-6 text-sm leading-relaxed">
                <p>
                  <strong className="text-foreground">Embed</strong> drops this agent onto a
                  third-party site as a floating chat widget. You generate an origin-scoped token,
                  paste a <code>&lt;script&gt;</code> snippet into the partner site&apos;s HTML, and
                  the widget loads in a Shadow DOM (no CSS clash with the host page).
                </p>
                <p>
                  Save the agent first to generate embed tokens and configure the widget&apos;s
                  appearance.
                </p>
              </div>
            )}
          </SectionCard>
        </TabsContent>
      </Tabs>
    </form>
  );
}

/**
 * Live preview of the merged system prompt the LLM will actually receive.
 * Composes via the same helper that the chat handler and workflow
 * agent_call executor use, so what shows here is what the model gets.
 */
function EffectivePromptPreview({
  resolved,
  profile,
  runtimePromptManaged,
}: {
  resolved: ReturnType<typeof resolveEffectivePrompt>;
  profile: AgentProfileSummary | null;
  // When true the agent's prompt is built in app code, so these stored fields
  // are NOT what the LLM receives — re-label the panel so it doesn't mislead.
  runtimePromptManaged: boolean;
}) {
  const composed = composeSystemPromptString(resolved);
  const sources = resolved.sources;

  function sourceLabel(source: typeof sources.persona): { label: string; tone: string } {
    switch (source) {
      case 'profile':
        return { label: `from profile "${profile?.name ?? ''}"`, tone: 'text-muted-foreground' };
      case 'agent':
        return { label: 'override', tone: 'text-tone-warning-foreground' };
      case 'profile+agent':
        return {
          label: 'profile + agent additions',
          tone: 'text-tone-info-foreground',
        };
      case 'none':
      default:
        return { label: 'unset', tone: 'text-muted-foreground' };
    }
  }

  return (
    <details className="bg-muted/20 rounded-md border">
      <summary className="cursor-pointer px-4 py-3 text-sm font-medium">
        Effective prompt preview{' '}
        {runtimePromptManaged ? (
          <span className="text-tone-warning-foreground font-normal">
            — NOT what the LLM sees (prompt built at runtime)
          </span>
        ) : (
          <span className="text-muted-foreground font-normal">— what the LLM actually sees</span>
        )}
      </summary>
      <div className="space-y-3 border-t px-4 py-3 text-sm">
        {/* Per-section source labels */}
        <div className="grid grid-cols-2 gap-1 text-xs sm:grid-cols-4">
          {(['persona', 'systemInstructions', 'guardrails', 'brandVoiceInstructions'] as const).map(
            (key) => {
              const label =
                key === 'systemInstructions'
                  ? 'Instructions'
                  : key === 'brandVoiceInstructions'
                    ? 'Brand voice'
                    : key === 'persona'
                      ? 'Persona'
                      : 'Guardrails';
              const src = key === 'systemInstructions' ? 'agent' : sources[key];
              const { label: sl, tone } = sourceLabel(src);
              return (
                <div key={key}>
                  <div className="text-muted-foreground font-medium">{label}</div>
                  <div className={tone}>{sl}</div>
                </div>
              );
            }
          )}
        </div>

        {/* Composed text */}
        <pre className="bg-background max-h-96 overflow-auto rounded-md border p-3 font-mono text-xs whitespace-pre-wrap">
          {composed || '(empty)'}
        </pre>
      </div>
    </details>
  );
}
