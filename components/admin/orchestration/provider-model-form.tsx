'use client';

/**
 * Provider Model Form
 *
 * Create/edit form for AiProviderModel. Uses react-hook-form + zodResolver
 * following the same pattern as provider-form.tsx and agent-form.tsx.
 */

import { useEffect, useMemo, useState, type ChangeEvent } from 'react';
import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';

import { Button } from '@/components/ui/button';
import {
  SharedSettingsSaveHint,
  useSharedSettingsReadOnly,
} from '@/components/admin/shared-settings-access';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { Checkbox } from '@/components/ui/checkbox';
import { FieldHelp } from '@/components/ui/field-help';
import { SaveError } from '@/components/forms/form-error';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { narrowParamProfile } from '@/lib/orchestration/llm/db-model-adapter';
import { useSaveFailure } from '@/lib/hooks/use-save-failure';
import { useTimeout } from '@/lib/hooks/use-timeout';
import {
  hasSplitPricing,
  isHalfPrice,
  MAX_PRICE_PER_MILLION_TOKENS,
  missingPriceField,
  PRICE_PAIR_MESSAGE,
} from '@/lib/validations/model-pricing';
import {
  DEPLOYMENT_PROFILES,
  DEPLOYMENT_PROFILE_META,
  MODEL_CAPABILITIES,
  STORAGE_ONLY_CAPABILITIES,
  TIER_ROLE_META,
  type DeploymentProfile,
  type ModelCapability,
  type TierRole,
} from '@/types/orchestration';
import { SectionCard } from '@/components/admin/page-parts/section-card';

// Display metadata for each capability checkbox. Order here matches
// render order in the UI. FieldHelp copy mirrors the test-model route's
// disabled-button messages so the same vocabulary is used in both
// places.
const CAPABILITY_META: Record<
  ModelCapability,
  { label: string; help: string; runtime: 'engine' | 'storage' }
> = {
  chat: {
    label: 'Chat',
    help: 'Text generation via /v1/chat/completions — the workhorse capability for most agents.',
    runtime: 'engine',
  },
  reasoning: {
    label: 'Reasoning',
    help: 'Frontier reasoning models (o1, o3, o4). Today they still run through chat(); the badge distinguishes cost/latency tier from plain chat.',
    runtime: 'engine',
  },
  embedding: {
    label: 'Embedding',
    help: 'Produces vector embeddings for semantic search. Pairs with the dimensions / quality fields below.',
    runtime: 'engine',
  },
  audio: {
    label: 'Audio',
    help: 'Speech-to-text (Whisper) or text-to-speech. Resolved by getAudioProvider() for mic input in the streaming chat.',
    runtime: 'engine',
  },
  image: {
    label: 'Image',
    help: 'Image generation (DALL·E, gpt-image). Stored for inventory; the orchestration engine has no runtime path for image models.',
    runtime: 'storage',
  },
  moderation: {
    label: 'Moderation',
    help: 'Content moderation (text-moderation-latest). Stored for inventory; the orchestration engine has no runtime path for moderation models.',
    runtime: 'storage',
  },
  vision: {
    label: 'Vision',
    help: 'Accepts image attachments as part of a chat turn. Required for the per-agent attach-image control. Distinct from `image` (generation).',
    runtime: 'engine',
  },
  documents: {
    label: 'Documents',
    help: 'Accepts PDF / document attachments as part of a chat turn natively (no pre-extraction). Required for the per-agent attach-PDF control.',
    runtime: 'engine',
  },
};

function toSlug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

// ---------------------------------------------------------------------------
// Schema (client-side subset)
// ---------------------------------------------------------------------------

/** Radix Select forbids `''` as an item value, so "no replacement" has a sentinel. */
const NO_REPLACEMENT = 'none';

/**
 * A price per 1M tokens as typed: empty for "not set", otherwise a number up
 * to the server's limit, so a too-large figure is caught under its own field
 * rather than as a generic save error.
 */
const priceField = z
  .string()
  .max(20)
  .refine((v) => v === '' || /^\d+(\.\d+)?$/.test(v), 'Must be a number')
  .refine(
    (v) => v === '' || Number(v) <= MAX_PRICE_PER_MILLION_TOKENS,
    `At most ${MAX_PRICE_PER_MILLION_TOKENS} per 1M tokens`
  );

const modelFormSchema = z
  .object({
    name: z.string().min(1, 'Name is required').max(100),
    slug: z
      .string()
      .min(1, 'Slug is required')
      .max(80)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    providerSlug: z.string().min(1, 'Provider slug is required').max(50),
    modelId: z.string().min(1, 'Model ID is required').max(100),
    description: z.string().min(1, 'Description is required').max(2000),
    capabilities: z.array(z.enum(MODEL_CAPABILITIES)).min(1, 'At least one capability is required'),
    tierRole: z.enum(['thinking', 'worker', 'infrastructure', 'control_plane', 'embedding']),
    deploymentProfiles: z
      .array(z.enum(['hosted', 'sovereign']))
      .min(1, 'At least one deployment profile is required'),
    reasoningDepth: z.enum(['very_high', 'high', 'medium', 'none']),
    latency: z.enum(['very_fast', 'fast', 'medium']),
    costEfficiency: z.enum(['very_high', 'high', 'medium', 'none']),
    contextLength: z.enum(['very_high', 'high', 'medium', 'n_a']),
    toolUse: z.enum(['strong', 'moderate', 'none']),
    // Wire-level parameter convention. `'auto'` is the sentinel for "not set"
    // (the runtime derives a fallback via `deriveParamProfile`). Radix
    // Select forbids an empty-string value on `<SelectItem>` so we can't
    // use `''` as the sentinel even though that's how the column persists
    // (NULL → "not set"). The submit handler translates `'auto'` → null.
    paramProfile: z.enum(['auto', 'openai-legacy', 'openai-reasoning', 'anthropic', 'gemini']),
    bestRole: z.string().min(1, 'Best role is required').max(200),
    // Embedding-specific
    dimensions: z
      .string()
      .max(10)
      .refine((v) => v === '' || /^[1-9]\d*$/.test(v), 'Must be a positive whole number'),
    schemaCompatible: z.boolean(),
    costPerMillionTokens: z
      .string()
      .max(20)
      .refine((v) => v === '' || /^\d+(\.\d+)?$/.test(v), 'Must be a number'),
    // Chat pricing, input and output apart (t-774). Entered as a pair.
    inputCostPerMillionTokens: priceField,
    outputCostPerMillionTokens: priceField,
    hasFreeTier: z.boolean(),
    local: z.boolean(),
    quality: z.enum(['high', 'medium', 'budget', '']),
    strengths: z.string().max(500),
    setup: z.string().max(500),
    isActive: z.boolean(),
    // Vendor retirement (§136 t-1064). `''` = none; the server checks the
    // day is real and the replacement passes `checkReplacement`.
    retiresAt: z.string().refine((v) => v === '' || /^\d{4}-\d{2}-\d{2}$/.test(v), 'Pick a day'),
    replacementId: z.string(),
  })
  .superRefine((data, ctx) => {
    if (data.replacementId !== NO_REPLACEMENT && data.retiresAt === '') {
      ctx.addIssue({
        code: 'custom',
        path: ['retiresAt'],
        message: 'Set a retirement date before naming a replacement',
      });
    }
  })
  .superRefine((data, ctx) => {
    // Only while the pricing section is shown: a hidden field's error would
    // block Save with nothing on screen, and submit leaves hidden prices alone.
    if (!hasSplitPricing(data.capabilities)) return;
    const input = data.inputCostPerMillionTokens || null;
    const output = data.outputCostPerMillionTokens || null;
    if (!isHalfPrice(input, output)) return;
    ctx.addIssue({
      code: 'custom',
      path: [missingPriceField(input)],
      message: PRICE_PAIR_MESSAGE,
    });
  });

type ModelFormData = z.infer<typeof modelFormSchema>;

/**
 * Server path → the field that shows its message. Only fields that render
 * `errors.x` are listed; every other path joins the summary by Save
 * (`.context/ui/form-errors.md`). The price and embedding fields are added
 * only while their sections are on the page.
 */
const SERVER_FIELDS: Partial<Record<string, keyof ModelFormData>> = {
  providerSlug: 'providerSlug',
  modelId: 'modelId',
  name: 'name',
  slug: 'slug',
  description: 'description',
  capabilities: 'capabilities',
  tierRole: 'tierRole',
  deploymentProfiles: 'deploymentProfiles',
  bestRole: 'bestRole',
  retiresAt: 'retiresAt',
  replacementId: 'replacementId',
};

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export interface ProviderModelData {
  id: string;
  slug: string;
  providerSlug: string;
  modelId: string;
  name: string;
  description: string;
  capabilities: string[];
  tierRole: string;
  deploymentProfiles?: string[];
  reasoningDepth: string;
  latency: string;
  costEfficiency: string;
  contextLength: string;
  toolUse: string;
  paramProfile?: string | null;
  bestRole: string;
  dimensions?: number | null;
  schemaCompatible?: boolean | null;
  costPerMillionTokens?: number | null;
  inputCostPerMillionTokens?: number | null;
  outputCostPerMillionTokens?: number | null;
  hasFreeTier?: boolean | null;
  local?: boolean;
  quality?: string | null;
  strengths?: string | null;
  setup?: string | null;
  isDefault: boolean;
  isActive: boolean;
  /** ISO timestamp of the day the vendor retires it (§136 t-1064), or null. */
  retiresAt?: string | null;
  replacementId?: string | null;
}

/** A same-provider model the edit page offers as a replacement. */
export interface ReplacementOption {
  id: string;
  name: string;
  modelId: string;
}

interface ProviderModelFormProps {
  model?: ProviderModelData;
  /**
   * Edit mode: the models on this one's provider an admin may name as its
   * replacement. The edit page narrows them to the eligible ones; the server
   * checks the choice again.
   */
  replacementOptions?: ReplacementOption[];
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function ProviderModelForm({ model, replacementOptions = [] }: ProviderModelFormProps) {
  // English-only (#1450): the console stays English, catalogued so an app can reword the tenant.
  const tEn = useTranslations('englishOnly.orchestration.modelForm');
  const readOnly = useSharedSettingsReadOnly();
  const router = useRouter();
  const schedule = useTimeout();
  const isEdit = !!model;

  const [submitting, setSubmitting] = useState(false);
  const [saved, setSaved] = useState(false);
  const [slugEdited, setSlugEdited] = useState(false);

  const {
    register,
    handleSubmit,
    setValue,
    setError,
    watch,
    formState: { errors },
  } = useForm<ModelFormData>({
    resolver: zodResolver(modelFormSchema),
    defaultValues: {
      name: model?.name ?? '',
      slug: model?.slug ?? '',
      providerSlug: model?.providerSlug ?? '',
      modelId: model?.modelId ?? '',
      description: model?.description ?? '',
      capabilities: ((): ModelCapability[] => {
        // Pre-fill from the saved row, intersected with the current
        // valid set so a row carrying a deprecated capability doesn't
        // wedge the form. Default to ['chat'] in create mode.
        const incoming = model?.capabilities ?? [];
        const valid = incoming.filter((c): c is ModelCapability =>
          (MODEL_CAPABILITIES as readonly string[]).includes(c)
        );
        return valid.length > 0 ? valid : model ? [] : ['chat'];
      })(),
      tierRole: (model?.tierRole as ModelFormData['tierRole']) ?? 'thinking',
      deploymentProfiles: ((): DeploymentProfile[] => {
        // Mirrors the `capabilities` pattern above: filter the saved
        // values against the current allowlist so a row carrying a
        // future or deprecated profile token doesn't widen into the
        // form's enum-typed default via an unsafe `as` cast. Default
        // to `['hosted']` when no valid value remains.
        const incoming = model?.deploymentProfiles ?? [];
        const valid = incoming.filter((p): p is DeploymentProfile =>
          (DEPLOYMENT_PROFILES as readonly string[]).includes(p)
        );
        return valid.length > 0 ? valid : ['hosted'];
      })(),
      reasoningDepth: (model?.reasoningDepth as ModelFormData['reasoningDepth']) ?? 'medium',
      latency: (model?.latency as ModelFormData['latency']) ?? 'medium',
      costEfficiency: (model?.costEfficiency as ModelFormData['costEfficiency']) ?? 'medium',
      contextLength: (model?.contextLength as ModelFormData['contextLength']) ?? 'medium',
      toolUse: (model?.toolUse as ModelFormData['toolUse']) ?? 'moderate',
      paramProfile: narrowParamProfile(model?.paramProfile) ?? 'auto',
      bestRole: model?.bestRole ?? '',
      dimensions: model?.dimensions?.toString() ?? '',
      schemaCompatible: model?.schemaCompatible ?? false,
      costPerMillionTokens: model?.costPerMillionTokens?.toString() ?? '',
      inputCostPerMillionTokens: model?.inputCostPerMillionTokens?.toString() ?? '',
      outputCostPerMillionTokens: model?.outputCostPerMillionTokens?.toString() ?? '',
      hasFreeTier: model?.hasFreeTier ?? false,
      local: model?.local ?? false,
      quality: (model?.quality as ModelFormData['quality']) ?? '',
      strengths: model?.strengths ?? '',
      setup: model?.setup ?? '',
      isActive: model?.isActive ?? true,
      retiresAt: model?.retiresAt?.slice(0, 10) ?? '',
      replacementId: model?.replacementId ?? NO_REPLACEMENT,
    },
  });

  const isActive = watch('isActive');
  const replacementId = watch('replacementId');
  const currentName = watch('name');
  const providerSlug = watch('providerSlug');
  // The options are the saved provider's models. While the provider is being
  // changed none of them qualify, so none is offered, and the save clears the
  // stored one (a replacement must be on the model's own provider).
  const providerChanged = isEdit && providerSlug !== model.providerSlug;
  const offeredReplacements = providerChanged ? [] : replacementOptions;
  const capabilities = watch('capabilities');
  const hasEmbedding = capabilities.includes('embedding');
  // Chat and reasoning models carry input/output prices (t-774).
  const hasPricing = hasSplitPricing(capabilities);
  const serverFields = useMemo(
    (): Partial<Record<string, keyof ModelFormData>> => ({
      ...SERVER_FIELDS,
      ...(hasPricing
        ? {
            inputCostPerMillionTokens: 'inputCostPerMillionTokens',
            outputCostPerMillionTokens: 'outputCostPerMillionTokens',
          }
        : {}),
      ...(hasEmbedding
        ? { dimensions: 'dimensions', costPerMillionTokens: 'costPerMillionTokens' }
        : {}),
    }),
    [hasPricing, hasEmbedding]
  );
  const save = useSaveFailure({
    fallback: 'Something went wrong',
    fields: serverFields,
    setError,
    errors,
  });
  // Subset check: when the selection is non-empty and contains only
  // storage-only capabilities, render a clarifying note so operators
  // know the engine won't invoke this row at runtime.
  const storageOnlySet = new Set<ModelCapability>(STORAGE_ONLY_CAPABILITIES);
  const isStorageOnly = capabilities.length > 0 && capabilities.every((c) => storageOnlySet.has(c));

  function toggleCapability(cap: ModelCapability, checked: boolean): void {
    const next = new Set<ModelCapability>(capabilities);
    if (checked) next.add(cap);
    else next.delete(cap);
    setValue('capabilities', Array.from(next), {
      shouldValidate: true,
      shouldDirty: true,
    });
  }

  // Auto-fill slug from providerSlug + name in create mode
  useEffect(() => {
    if (isEdit || slugEdited) return;
    const parts = [providerSlug, currentName].filter(Boolean);
    if (parts.length > 0) setValue('slug', toSlug(parts.join('-')), { shouldValidate: false });
  }, [currentName, providerSlug, slugEdited, isEdit, setValue]);

  async function onSubmit(data: ModelFormData) {
    setSubmitting(true);
    setSaved(false);

    // Zod's `.min(1)` already enforces "at least one capability"; the
    // Zod resolver surfaces it via `errors.capabilities` before
    // onSubmit ever runs. No second check needed here.
    const payload: Record<string, unknown> = {
      name: data.name,
      slug: data.slug,
      providerSlug: data.providerSlug,
      modelId: data.modelId,
      description: data.description,
      capabilities: data.capabilities,
      tierRole: data.tierRole,
      deploymentProfiles: data.deploymentProfiles,
      reasoningDepth: data.reasoningDepth,
      latency: data.latency,
      costEfficiency: data.costEfficiency,
      contextLength: data.contextLength,
      toolUse: data.toolUse,
      // `'auto'` is the form sentinel for "let the runtime derive it" —
      // persist as null so the DB column matches the on-write intent.
      // The runtime applies `deriveParamProfile()` for null rows.
      paramProfile: data.paramProfile === 'auto' ? null : data.paramProfile,
      bestRole: data.bestRole,
      isActive: data.isActive,
      local: data.local,
    };

    // Retirement: edit only. An empty day clears the retirement; emptying the
    // day field has already reset the replacement on screen.
    if (isEdit) {
      payload.retiresAt = data.retiresAt === '' ? null : data.retiresAt;
      payload.replacementId =
        data.replacementId === NO_REPLACEMENT || providerChanged ? null : data.replacementId;
    }

    // Prices: sent as a pair, or cleared as a pair on edit — but only while
    // the pricing section is shown. A model without chat or reasoning keeps
    // whatever prices it has (the adapter ignores them for such a row), and
    // wiping them when the
    // section is hidden lost a reasoning row's seeded prices.
    if (hasPricing && data.inputCostPerMillionTokens !== '') {
      payload.inputCostPerMillionTokens = parseFloat(data.inputCostPerMillionTokens);
      payload.outputCostPerMillionTokens = parseFloat(data.outputCostPerMillionTokens);
    } else if (hasPricing && isEdit) {
      payload.inputCostPerMillionTokens = null;
      payload.outputCostPerMillionTokens = null;
    }

    // Include embedding fields when embedding capability is set
    if (data.capabilities.includes('embedding')) {
      if (data.dimensions) payload.dimensions = parseInt(data.dimensions, 10);
      payload.schemaCompatible = data.schemaCompatible;
      if (data.costPerMillionTokens)
        payload.costPerMillionTokens = parseFloat(data.costPerMillionTokens);
      payload.hasFreeTier = data.hasFreeTier;
      if (data.quality) payload.quality = data.quality;
      if (data.strengths) payload.strengths = data.strengths;
      if (data.setup) payload.setup = data.setup;
    } else if (isEdit) {
      // Clear stale embedding fields when capability is removed
      payload.dimensions = null;
      payload.schemaCompatible = null;
      // `costPerMillionTokens` is cleared only when the edit removes the
      // embedding capability: then it was the embedding rate, and left in
      // place it would price chat turns. Otherwise it is a chat row's blended
      // fallback price, and clearing it unpriced every edited chat model.
      if (model.capabilities.includes('embedding')) payload.costPerMillionTokens = null;
      payload.hasFreeTier = null;
      payload.quality = null;
      payload.strengths = null;
      payload.setup = null;
    }

    try {
      if (isEdit) {
        await apiClient.patch(API.ADMIN.ORCHESTRATION.providerModelById(model.id), {
          body: payload,
        });
        // The page's "Retirement and uses" panel is drawn on the server from
        // the saved row; re-render it so it shows what was just saved.
        router.refresh();
        setSaved(true);
        schedule(() => setSaved(false), 2000);
      } else {
        const created = await apiClient.post<{ id: string }>(
          API.ADMIN.ORCHESTRATION.PROVIDER_MODELS,
          { body: payload }
        );
        router.push(`/admin/orchestration/provider-models/${created.id}?created=1`);
      }
    } catch (err) {
      save.report(err);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form
      method="post"
      noValidate
      onSubmit={save.submit(handleSubmit(onSubmit, save.invalid))}
      className="space-y-6"
    >
      {/* Sticky action bar, with the save error under it so it stays in view */}
      <div className="bg-canvas/95 sticky top-0 z-10 -mx-2 space-y-2 border-b px-2 py-3 backdrop-blur">
        <div className="flex items-center justify-between">
          <div>{saved && <p className="text-tone-success-foreground text-sm">Saved</p>}</div>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" asChild>
              <Link href="/admin/orchestration/providers?tab=models">Cancel</Link>
            </Button>
            <SharedSettingsSaveHint />
            <Button type="submit" disabled={readOnly || submitting || saved}>
              {submitting ? 'Saving...' : isEdit ? 'Save changes' : 'Create model'}
            </Button>
          </div>
        </div>
        <SaveError failure={save.failure} />
      </div>
      <SectionCard as="div">
        <fieldset disabled={submitting} className="space-y-6">
          {/* Provider Slug & Model ID */}
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="providerSlug">
                Provider Slug{' '}
                <FieldHelp title="Provider slug">
                  The slug of the provider this model belongs to (e.g. &quot;openai&quot;,
                  &quot;anthropic&quot;, &quot;voyage&quot;). Must match an existing provider config
                  for the configured-status dot to appear green in the matrix.
                </FieldHelp>
              </Label>
              <Input id="providerSlug" {...register('providerSlug')} placeholder="e.g. openai" />
              {errors.providerSlug && (
                <p className="text-destructive text-xs">{errors.providerSlug.message}</p>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor="modelId">
                Model ID{' '}
                <FieldHelp title="Model ID">
                  The API model identifier sent to the provider (e.g. &quot;gpt-5&quot;,
                  &quot;claude-opus-4-6&quot;, &quot;voyage-3&quot;).
                </FieldHelp>
              </Label>
              <Input id="modelId" {...register('modelId')} placeholder="e.g. gpt-5" />
              {errors.modelId && (
                <p className="text-destructive text-xs">{errors.modelId.message}</p>
              )}
            </div>
          </div>

          {/* Name & Slug */}
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="name">Display Name</Label>
              <Input id="name" {...register('name')} placeholder="e.g. GPT-5" />
              {errors.name && <p className="text-destructive text-xs">{errors.name.message}</p>}
            </div>
            <div className="space-y-2">
              <Label htmlFor="slug">
                Slug{' '}
                <FieldHelp title="Slug">
                  Unique identifier used in URLs and API references. Auto-derived from provider slug
                  + name in create mode.{isEdit ? ' Cannot be changed after creation.' : ''}
                </FieldHelp>
              </Label>
              <Input
                id="slug"
                {...register('slug', {
                  onChange: () => setSlugEdited(true),
                })}
                disabled={isEdit}
                placeholder="e.g. openai-gpt-5"
              />
              {errors.slug && <p className="text-destructive text-xs">{errors.slug.message}</p>}
            </div>
          </div>

          {/* Description */}
          <div className="space-y-2">
            <Label htmlFor="description">Description</Label>
            <Textarea
              id="description"
              {...register('description')}
              rows={3}
              placeholder="Brief description of this model's strengths and characteristics."
            />
            {errors.description && (
              <p className="text-destructive text-xs">{errors.description.message}</p>
            )}
          </div>

          {/* Capabilities */}
          <div className="space-y-2">
            <Label>
              Capabilities{' '}
              <FieldHelp title="Capabilities">
                Select every capability this model serves. Most rows are single-capability; some
                models support both chat and embedding. Image and moderation are stored as inventory
                — the orchestration engine does not invoke these capabilities at runtime.
              </FieldHelp>
            </Label>
            {/* The field's id, and focusable, so a rejected set can take focus. */}
            <div
              id="capabilities"
              tabIndex={-1}
              className="grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-3"
              role="group"
              aria-label="Model capabilities"
            >
              {MODEL_CAPABILITIES.map((cap) => {
                const meta = CAPABILITY_META[cap];
                const id = `cap-${cap}`;
                return (
                  <div key={cap} className="flex items-center gap-2 text-sm">
                    <Checkbox
                      id={id}
                      checked={capabilities.includes(cap)}
                      onCheckedChange={(v) => toggleCapability(cap, !!v)}
                    />
                    <label htmlFor={id} className="flex items-center gap-1">
                      {meta.label}
                      <FieldHelp title={meta.label}>{meta.help}</FieldHelp>
                    </label>
                  </div>
                );
              })}
            </div>
            {errors.capabilities && (
              <p className="text-destructive text-xs">{errors.capabilities.message}</p>
            )}
            {isStorageOnly && (
              <p className="text-muted-foreground text-xs">
                Storage-only — the orchestration engine does not currently invoke image or
                moderation models from chat or workflow runs. The row appears in audits and
                inventory but cannot be bound to an agent as a runtime model.
              </p>
            )}
          </div>

          {/* Tier Role */}
          <div className="space-y-2">
            <Label htmlFor="tierRole">
              Tier Role{' '}
              <FieldHelp title="Tier roles">
                <p>
                  Each model belongs to a tier that describes its primary role in an agent
                  architecture. The decision heuristic uses this to recommend models.
                </p>
              </FieldHelp>
            </Label>
            <Select
              defaultValue={model?.tierRole ?? 'thinking'}
              onValueChange={(v) => setValue('tierRole', v as ModelFormData['tierRole'])}
            >
              <SelectTrigger id="tierRole">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(
                  Object.entries(TIER_ROLE_META) as [
                    TierRole,
                    { label: string; description: string },
                  ][]
                ).map(([key, meta]) => (
                  <SelectItem key={key} value={key}>
                    {meta.label} — {meta.description}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {errors.tierRole && (
              <p className="text-destructive text-xs">{errors.tierRole.message}</p>
            )}
          </div>

          {/* Deployment profile — orthogonal to tier role. A model carries
            one or more profiles describing where it runs. */}
          <div className="space-y-2">
            <Label>
              Deployment{' '}
              <FieldHelp title="Deployment profile">
                <p>
                  Where the model runs &mdash; orthogonal to its tier role. <strong>Hosted</strong>{' '}
                  means the vendor&apos;s managed API; <strong>Sovereign</strong> means it runs on
                  your own infrastructure (Ollama, vLLM, self-hosted). A model can carry both if
                  it&apos;s available either way.
                </p>
              </FieldHelp>
            </Label>
            {/* The field's id, and focusable, so a rejected set can take focus. */}
            <div
              id="deploymentProfiles"
              tabIndex={-1}
              className="space-y-2"
              role="group"
              aria-label="Deployment profiles"
            >
              {DEPLOYMENT_PROFILES.map((profile) => {
                const meta = DEPLOYMENT_PROFILE_META[profile];
                const checked = watch('deploymentProfiles')?.includes(profile) ?? false;
                const inputId = `deployment-profile-${profile}`;
                return (
                  <label
                    key={profile}
                    htmlFor={inputId}
                    className="hover:bg-muted/50 flex items-start gap-3 rounded-md border p-3"
                  >
                    <Checkbox
                      id={inputId}
                      checked={checked}
                      onCheckedChange={(next) => {
                        const current = new Set<DeploymentProfile>(
                          watch('deploymentProfiles') ?? []
                        );
                        if (next) current.add(profile);
                        else current.delete(profile);
                        setValue('deploymentProfiles', Array.from(current), {
                          shouldValidate: true,
                          shouldDirty: true,
                        });
                      }}
                    />
                    <div className="space-y-0.5">
                      <p className="text-sm font-medium">{meta.label}</p>
                      <p className="text-muted-foreground text-xs">{meta.description}</p>
                    </div>
                  </label>
                );
              })}
            </div>
            {errors.deploymentProfiles && (
              <p className="text-destructive text-xs">{errors.deploymentProfiles.message}</p>
            )}
          </div>

          {/* Rating dimensions */}
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label>
                Reasoning Depth{' '}
                <FieldHelp title="Reasoning depth">
                  How deeply the model can reason through complex, multi-step problems. &quot;Very
                  High&quot; = frontier reasoning models, &quot;None&quot; = no chain-of-thought
                  capability.
                </FieldHelp>
              </Label>
              <Select
                defaultValue={model?.reasoningDepth ?? 'medium'}
                onValueChange={(v) =>
                  setValue('reasoningDepth', v as ModelFormData['reasoningDepth'])
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="very_high">Very High</SelectItem>
                  <SelectItem value="high">High</SelectItem>
                  <SelectItem value="medium">Medium</SelectItem>
                  <SelectItem value="none">None</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>
                Latency{' '}
                <FieldHelp title="Latency">
                  Response speed. &quot;Very Fast&quot; = sub-second first token (e.g. Groq),
                  &quot;Medium&quot; = typical cloud API latency.
                </FieldHelp>
              </Label>
              <Select
                defaultValue={model?.latency ?? 'medium'}
                onValueChange={(v) => setValue('latency', v as ModelFormData['latency'])}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="very_fast">Very Fast</SelectItem>
                  <SelectItem value="fast">Fast</SelectItem>
                  <SelectItem value="medium">Medium</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>
                Cost Efficiency{' '}
                <FieldHelp title="Cost efficiency">
                  How cost-effective the model is per token. &quot;Very High&quot; = cheapest tier
                  (e.g. open models, small workers), &quot;None&quot; = premium pricing.
                </FieldHelp>
              </Label>
              <Select
                defaultValue={model?.costEfficiency ?? 'medium'}
                onValueChange={(v) =>
                  setValue('costEfficiency', v as ModelFormData['costEfficiency'])
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="very_high">Very High</SelectItem>
                  <SelectItem value="high">High</SelectItem>
                  <SelectItem value="medium">Medium</SelectItem>
                  <SelectItem value="none">None</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>
                Context Length{' '}
                <FieldHelp title="Context length">
                  Maximum input context window. &quot;Very High&quot; = 200k+ tokens,
                  &quot;N/A&quot; = not applicable (e.g. embedding models).
                </FieldHelp>
              </Label>
              <Select
                defaultValue={model?.contextLength ?? 'medium'}
                onValueChange={(v) =>
                  setValue('contextLength', v as ModelFormData['contextLength'])
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="very_high">Very High</SelectItem>
                  <SelectItem value="high">High</SelectItem>
                  <SelectItem value="medium">Medium</SelectItem>
                  <SelectItem value="n_a">N/A</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>
                Tool Use{' '}
                <FieldHelp title="Tool use">
                  Function calling / tool-use capability. &quot;Strong&quot; = reliable structured
                  output and parallel tool calls, &quot;None&quot; = no function calling support.
                </FieldHelp>
              </Label>
              <Select
                defaultValue={model?.toolUse ?? 'moderate'}
                onValueChange={(v) => setValue('toolUse', v as ModelFormData['toolUse'])}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="strong">Strong</SelectItem>
                  <SelectItem value="moderate">Moderate</SelectItem>
                  <SelectItem value="none">None</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {/* Param Profile — wire-level convention. Drives whether the
            runtime sends `max_tokens` vs `max_completion_tokens`, etc. */}
          <div className="space-y-2">
            <Label>
              Param Profile{' '}
              <FieldHelp title="Param profile">
                <p>
                  Wire-level parameter convention the model expects. Determines whether the runtime
                  sends <code>max_tokens</code> or <code>max_completion_tokens</code>, and whether
                  <code> temperature</code> is honoured.
                </p>
                <ul className="mt-2 list-disc space-y-1 pl-4">
                  <li>
                    <strong>OpenAI legacy</strong> — <code>max_tokens</code>, free{' '}
                    <code>temperature</code>. Use for gpt-4o, gpt-4, gpt-3.5, and any Llama /
                    Mixtral hosted via Groq / Together / Fireworks.
                  </li>
                  <li>
                    <strong>OpenAI reasoning</strong> — <code>max_completion_tokens</code>,{' '}
                    <code>temperature</code> locked to 1 (engine skips the send). Use for o1/o3/o4
                    and gpt-5 family.
                  </li>
                  <li>
                    <strong>Anthropic</strong> — used by the Anthropic provider class only.
                  </li>
                  <li>
                    <strong>Gemini</strong> — reserved for a future Gemini provider class.
                  </li>
                </ul>
                <p className="mt-2">
                  Leave on <em>Auto</em> to let the runtime derive a profile from the model id and
                  provider — safe default for most rows. Set explicitly when an automated derivation
                  gets it wrong (e.g. a renamed o-series model that no longer matches the
                  heuristic).
                </p>
              </FieldHelp>
            </Label>
            <Select
              defaultValue={model?.paramProfile ?? 'auto'}
              onValueChange={(v) => setValue('paramProfile', v as ModelFormData['paramProfile'])}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">Auto (derive from model id)</SelectItem>
                <SelectItem value="openai-legacy">
                  OpenAI legacy — max_tokens, free temperature
                </SelectItem>
                <SelectItem value="openai-reasoning">
                  OpenAI reasoning — max_completion_tokens, temperature locked
                </SelectItem>
                <SelectItem value="anthropic">Anthropic — max_tokens required</SelectItem>
                <SelectItem value="gemini">Gemini — maxOutputTokens</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {/* Best Role */}
          <div className="space-y-2">
            <Label htmlFor="bestRole">
              Best Role{' '}
              <FieldHelp title="Best role">
                Free-text description of what this model is best suited for in an agent architecture
                (e.g. &quot;Planner / orchestrator&quot;, &quot;Premium embeddings&quot;).
              </FieldHelp>
            </Label>
            <Input
              id="bestRole"
              {...register('bestRole')}
              placeholder="e.g. Planner / orchestrator"
            />
            {errors.bestRole && (
              <p className="text-destructive text-xs">{errors.bestRole.message}</p>
            )}
          </div>

          {/* Chat pricing (t-774) */}
          {hasPricing && (
            <div className="space-y-4 rounded-md border p-4">
              <h3 className="text-sm font-semibold">Chat Pricing</h3>
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="inputCostPerMillionTokens">
                    Input / 1M Tokens (USD){' '}
                    <FieldHelp title="Input price per million tokens">
                      <p>
                        The provider&apos;s published price per million <strong>input</strong>{' '}
                        tokens (the prompt: system instructions, history, retrieved context), in
                        USD.
                      </p>
                      <p className="mt-2">
                        Used to record the cost of each chat turn, and by budgets and cost caps. A
                        model with a published price in the built-in list or OpenRouter&apos;s
                        catalogue keeps that price, whatever is set here; this sets the price for
                        models only the matrix knows, such as dated snapshots and new releases. Set
                        it together with the output price.
                      </p>
                    </FieldHelp>
                  </Label>
                  <Input
                    id="inputCostPerMillionTokens"
                    {...register('inputCostPerMillionTokens')}
                    placeholder="e.g. 3"
                  />
                  {errors.inputCostPerMillionTokens && (
                    <p className="text-destructive text-xs">
                      {errors.inputCostPerMillionTokens.message}
                    </p>
                  )}
                </div>
                <div className="space-y-2">
                  <Label htmlFor="outputCostPerMillionTokens">
                    Output / 1M Tokens (USD){' '}
                    <FieldHelp title="Output price per million tokens">
                      <p>
                        The provider&apos;s published price per million <strong>output</strong>{' '}
                        tokens (the model&apos;s reply, including any reasoning tokens), in USD.
                        Usually several times the input price.
                      </p>
                      <p className="mt-2">Set it together with the input price.</p>
                    </FieldHelp>
                  </Label>
                  <Input
                    id="outputCostPerMillionTokens"
                    {...register('outputCostPerMillionTokens')}
                    placeholder="e.g. 15"
                  />
                  {errors.outputCostPerMillionTokens && (
                    <p className="text-destructive text-xs">
                      {errors.outputCostPerMillionTokens.message}
                    </p>
                  )}
                </div>
              </div>
              {model?.costPerMillionTokens != null &&
                model.inputCostPerMillionTokens == null &&
                model.outputCostPerMillionTokens == null && (
                  <p className="text-muted-foreground text-xs">
                    Until these are set, this row&apos;s single blended rate of $
                    {model.costPerMillionTokens} per million tokens is used for input and output
                    alike — unless the built-in price list or OpenRouter publishes a price for this
                    model, which is used instead.
                  </p>
                )}
            </div>
          )}

          {/* Embedding-specific fields */}
          {hasEmbedding && (
            <div className="space-y-4 rounded-md border p-4">
              <h3 className="text-sm font-semibold">Embedding Details</h3>
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="dimensions">
                    Dimensions{' '}
                    <FieldHelp title="Dimensions">
                      Native output dimensions of the embedding vector (e.g. 1536, 1024, 768).
                    </FieldHelp>
                  </Label>
                  <Input id="dimensions" {...register('dimensions')} placeholder="e.g. 1536" />
                  {errors.dimensions && (
                    <p className="text-destructive text-xs">{errors.dimensions.message}</p>
                  )}
                </div>
                <div className="space-y-2">
                  <Label htmlFor="costPerMillionTokens">
                    Cost / 1M Tokens (USD){' '}
                    <FieldHelp title="Cost per million tokens">
                      The provider&apos;s published price per million input tokens in USD. Used for
                      cost comparison in the embedding provider modal.
                    </FieldHelp>
                  </Label>
                  <Input
                    id="costPerMillionTokens"
                    {...register('costPerMillionTokens')}
                    placeholder="e.g. 0.02"
                  />
                  {errors.costPerMillionTokens && (
                    <p className="text-destructive text-xs">
                      {errors.costPerMillionTokens.message}
                    </p>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap gap-6">
                <div className="flex items-center gap-2 text-sm">
                  <Checkbox
                    id="schemaCompatible"
                    checked={watch('schemaCompatible')}
                    onCheckedChange={(v) => setValue('schemaCompatible', !!v)}
                  />
                  <label htmlFor="schemaCompatible">
                    Schema Compatible (1536-dim){' '}
                    <FieldHelp title="Schema compatible">
                      Can this model produce 1536-dim vectors compatible with the pgvector column?
                    </FieldHelp>
                  </label>
                </div>
                <div className="flex items-center gap-2 text-sm">
                  <Checkbox
                    id="hasFreeTier"
                    checked={watch('hasFreeTier')}
                    onCheckedChange={(v) => setValue('hasFreeTier', !!v)}
                  />
                  <label htmlFor="hasFreeTier">
                    Free Tier{' '}
                    <FieldHelp title="Free tier">
                      Whether the provider offers a free usage tier or free credits for this model.
                    </FieldHelp>
                  </label>
                </div>
                <div className="flex items-center gap-2 text-sm">
                  <Checkbox
                    id="localModel"
                    checked={watch('local')}
                    onCheckedChange={(v) => setValue('local', !!v)}
                  />
                  <label htmlFor="localModel">
                    Local / Self-hosted{' '}
                    <FieldHelp title="Local / self-hosted">
                      Whether this model runs on your own infrastructure (e.g. via Ollama). Local
                      models are preferred for the &quot;private&quot; intent.
                    </FieldHelp>
                  </label>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>
                    Quality{' '}
                    <FieldHelp title="Embedding quality">
                      Relative quality rating for embedding output. &quot;High&quot; = best
                      retrieval accuracy, &quot;Budget&quot; = optimised for cost over quality.
                    </FieldHelp>
                  </Label>
                  <Select
                    defaultValue={model?.quality ?? ''}
                    onValueChange={(v) => setValue('quality', v as ModelFormData['quality'])}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Select quality" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="high">High</SelectItem>
                      <SelectItem value="medium">Medium</SelectItem>
                      <SelectItem value="budget">Budget</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div className="space-y-2">
                <Label htmlFor="strengths">
                  Strengths{' '}
                  <FieldHelp title="Strengths">
                    Short description of what this embedding model excels at (e.g.
                    &quot;Best-in-class code retrieval&quot;, &quot;Multilingual support&quot;).
                  </FieldHelp>
                </Label>
                <Textarea
                  id="strengths"
                  {...register('strengths')}
                  rows={2}
                  placeholder="Brief description of this model's strengths"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="setup">
                  Setup Instructions{' '}
                  <FieldHelp title="Setup">
                    One-line setup hint for admins (e.g. &quot;API key → add as provider&quot;,
                    &quot;ollama pull nomic-embed-text&quot;).
                  </FieldHelp>
                </Label>
                <Input
                  id="setup"
                  {...register('setup')}
                  placeholder="e.g. API key → add as provider"
                />
              </div>
            </div>
          )}

          {isEdit && (
            <div className="space-y-4 rounded-md border p-4">
              <div>
                <h3 className="text-sm font-medium">Retirement</h3>
                <p className="text-muted-foreground text-xs">
                  When the provider has announced it will stop serving this model. It keeps working
                  until that day, so whatever uses it can be moved to the replacement first.
                </p>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="retiresAt">
                    Retires on{' '}
                    <FieldHelp title="Retires on">
                      The day the provider stops serving this model, from its deprecation notice,
                      read in UTC. Before that day the model is <em>retiring</em>; from that day it
                      is <em>retired</em> and calls to it fail at the provider. It stays offered
                      until you turn it off with the Active switch below. Leave empty when no
                      retirement is announced; clearing it also clears the replacement.
                    </FieldHelp>
                  </Label>
                  <Input
                    id="retiresAt"
                    type="date"
                    {...register('retiresAt', {
                      // A replacement only means something beside a day, so
                      // clearing the day clears it too, where the admin sees it.
                      onChange: (event: ChangeEvent<HTMLInputElement>) => {
                        if (event.target.value === '') {
                          setValue('replacementId', NO_REPLACEMENT, { shouldDirty: true });
                        }
                      },
                    })}
                  />
                  {errors.retiresAt && (
                    <p className="text-destructive text-xs">{errors.retiresAt.message}</p>
                  )}
                </div>
                <div className="space-y-2">
                  <Label>
                    Replacement <FieldHelp title="Replacement">{tEn('replacementHelp')}</FieldHelp>
                  </Label>
                  <Select
                    value={providerChanged ? NO_REPLACEMENT : replacementId}
                    onValueChange={(v) =>
                      setValue('replacementId', v, { shouldDirty: true, shouldValidate: true })
                    }
                  >
                    <SelectTrigger aria-label="Replacement">
                      <SelectValue placeholder="No replacement" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NO_REPLACEMENT}>No replacement</SelectItem>
                      {offeredReplacements.map((option) => (
                        <SelectItem key={option.id} value={option.id}>
                          {option.name} ({option.modelId})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {providerChanged && (
                    <p className="text-muted-foreground text-xs">
                      Saving a new provider clears the replacement. Choose one on that provider
                      after saving.
                    </p>
                  )}
                  {errors.replacementId && (
                    <p className="text-destructive text-xs">{errors.replacementId.message}</p>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Active toggle */}
          <div className="flex items-center gap-3">
            <Switch
              id="isActive"
              checked={isActive}
              onCheckedChange={(v) => setValue('isActive', v)}
            />
            <Label htmlFor="isActive">Active</Label>
            <span className="text-muted-foreground text-xs">
              Inactive models are hidden from the matrix and recommendations.
            </span>
          </div>
        </fieldset>
      </SectionCard>
    </form>
  );
}
