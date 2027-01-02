'use client';

/**
 * DefaultModelsForm — picks the system default model for each task
 * (routing / chat / reasoning / audio) used by agents that resolve
 * their binding dynamically (system seeds with empty
 * `provider`/`model`).
 *
 * Embeddings are not here on the Settings page: the Embedding model card
 * below it is the one control for them (t-1282). The setup wizard, which has
 * no such card, offers the slot while no embedding model is picked; once one
 * is, the slot decides nothing and the API refuses it.
 *
 * Lives on the Settings page — previously co-located with the Costs
 * page, which made it hard to find. The Costs page now links here
 * from a small "Edit default models" card.
 *
 * Schema-only structural validation client-side; the server
 * re-validates every model id against the registry on PATCH /settings.
 *
 * Dropdowns are populated from the `/models` response; not
 * tier-restricted (admins may deliberately override, e.g. run routing
 * on a frontier model). Every non-trivial field is wrapped in
 * `<FieldHelp>` per the cross-cutting contextual help directive.
 */

import Link from 'next/link';
import * as React from 'react';
import { useForm, Controller } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { AlertCircle, Check, Loader2, Save, Sparkles } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  SharedSettingsSaveHint,
  useSharedSettingsReadOnly,
} from '@/components/admin/shared-settings-access';
import { SaveError } from '@/components/forms/form-error';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { FieldHelp } from '@/components/ui/field-help';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import type { SaveFailure } from '@/lib/errors/save-error';
import { useSaveFailure } from '@/lib/hooks/use-save-failure';
import { TASK_TYPES, type OrchestrationSettings, type TaskType } from '@/types/orchestration';
import type { ModelInfo } from '@/lib/orchestration/llm/types';
import { formatAudioDefault, parseAudioDefault } from '@/lib/orchestration/llm/audio-default';
import { formatModelPin, parseModelPin, pinModelId } from '@/lib/orchestration/llm/model-pin';

export interface ProviderSummary {
  slug: string;
  name: string;
  isActive: boolean;
}

export interface EmbeddingModelSummary {
  /** Composite id "provider/model" — used as the SelectItem value too. */
  id: string;
  name: string;
  /** Display name of the provider (e.g. "OpenAI", "Voyage AI"). */
  provider: string;
  /** Bare model id sent to the provider API (e.g. "text-embedding-3-small"). */
  model: string;
}

/**
 * Audio-capable matrix rows used to populate the Audio default dropdown.
 * Sourced from `GET /provider-models?capability=audio&isActive=true` —
 * audio support is matrix-driven (per-row `capabilities: ['audio']`),
 * not part of the static chat model registry.
 */
export interface AudioModelSummary {
  /** Bare model id sent to provider.transcribe() (e.g. "whisper-1"). */
  model: string;
  /** Display name of the matrix row (e.g. "Whisper v1"). */
  name: string;
  /** Provider slug — matched against `providers` to scope the dropdown. */
  providerSlug: string;
}

export interface DefaultModelsFormProps {
  settings: OrchestrationSettings | null;
  /** Chat-capable models from the registry (chat / routing / reasoning). */
  models: ModelInfo[] | null;
  /** Configured providers — used to scope dropdowns and gate the no-provider CTA. */
  providers?: ProviderSummary[];
  /** Embedding-capable models, sourced from /embedding-models. Used in wizard mode only. */
  embeddingModels?: EmbeddingModelSummary[];
  /** Audio-capable matrix rows, sourced from /provider-models?capability=audio. */
  audioModels?: AudioModelSummary[];
  /**
   * When set, the form switches to wizard mode:
   *
   *   - the header Save button is hidden,
   *   - a single "Save & continue" button appears at the bottom of the
   *     card,
   *   - on a successful save (or when the form is pristine), `onComplete`
   *     fires so the wizard can advance to the next step.
   *
   * The form's data shape and validation stays identical to the settings
   * page — the wizard just embeds the same component instead of
   * duplicating the dropdown / suggestion UX.
   */
  wizardMode?: { onComplete: () => void };
}

// Narrower client-side schema — the server re-validates every model id
// against the registry, so we only enforce the structural parts here.
// Empty strings are valid: they mean "nothing saved for this task". Non-empty strings get round-tripped
// through the matrix-validated schema on the server.
const settingsFormSchema = z.object({
  routing: z.string(),
  chat: z.string(),
  reasoning: z.string(),
  embeddings: z.string(),
  audio: z.string(),
});

type SettingsFormData = z.input<typeof settingsFormSchema>;

/**
 * Server path → the slot that shows its message. The form sends the slots
 * under `defaultModels`; any other path joins the summary by Save
 * (`.context/ui/form-errors.md`).
 */
const SERVER_FIELDS: Partial<Record<string, keyof SettingsFormData>> = {
  'defaultModels.routing': 'routing',
  'defaultModels.chat': 'chat',
  'defaultModels.reasoning': 'reasoning',
  'defaultModels.embeddings': 'embeddings',
  'defaultModels.audio': 'audio',
};

/**
 * Task slots split for the wizard's Required / Optional view.
 *
 *   - Required: chat (needed by every system-seeded agent without a
 *     pinned model) and embeddings (needed by the knowledge-base
 *     pipeline). These two together are the minimum for the wizard's
 *     smoke-test step to succeed and for the KB to be usable.
 *
 *   - Optional: routing, which conversation summaries use, falls back
 *     to the chat default when unset (`summarizer.ts`); nothing built in
 *     reads the reasoning default; audio is only consulted when an agent
 *     has voice input enabled. Leaving these blank during setup is a
 *     legitimate choice.
 *
 * Settings page ignores this split and renders its four in a single
 * grid — operators editing existing config already know the priority.
 */
const REQUIRED_TASKS: readonly TaskType[] = ['chat', 'embeddings'];
/** The Settings page's slots: the Embedding model card sets the other one (t-1282). */
const SETTINGS_TASKS = TASK_TYPES.filter((task) => task !== 'embeddings');
const OPTIONAL_TASKS = ['routing', 'reasoning', 'audio'] as const satisfies readonly TaskType[];

/** What a slot's options are, for the line under a saved model that is not one of them. */
const TASK_KIND: Record<TaskType, string> = {
  routing: 'chat',
  chat: 'chat',
  reasoning: 'chat',
  embeddings: 'embedding',
  audio: 'speech-to-text',
};

const TASK_LABELS: Record<TaskType, { label: string; help: React.ReactNode }> = {
  routing: {
    label: 'Routing model',
    help: (
      <>
        <p>
          Used for small jobs beside a conversation, such as summarising a long one. A cheap, fast
          model is usually the right choice. Left unset, those jobs use the default chat model.
        </p>
        <p>
          Typical picks: <code>claude-haiku-4-5</code>, <code>gpt-4o-mini</code>, or a local
          7B-class model.
        </p>
      </>
    ),
  },
  chat: {
    label: 'Default chat model',
    help: (
      <>
        <p>
          Fallback model for agents that have not explicitly set their own model. Changing this
          immediately affects every agent using the &ldquo;use default&rdquo; option. A mid-range
          model balances cost and quality for most use cases.
        </p>
        <p>
          Typical picks: <code>claude-sonnet-4-6</code> or <code>gpt-4o</code>.
        </p>
      </>
    ),
  },
  reasoning: {
    label: 'Reasoning model',
    help: (
      <>
        <p>
          Used for multi-step reasoning tasks (tool loops, complex planning, capability
          orchestration). These tasks need the strongest reasoning, so pick the most capable (and
          typically most expensive) model your provider offers.
        </p>
        <p>Nothing built in uses it yet, so it can be left unset.</p>
        <p>
          Typical picks: <code>claude-opus-4-6</code> or <code>o1</code>-class models.
        </p>
      </>
    ),
  },
  embeddings: {
    label: 'Embeddings model',
    help: (
      <>
        <p>
          Converts text into numeric vectors so the knowledge base can find relevant documents. Used
          both when documents are uploaded (ingest) and when the agent searches (query).
        </p>
        <p>
          To change it later, use the Embedding model card under Orchestration → Settings. It
          re-embeds your documents before search moves to the new model.
        </p>
      </>
    ),
  },
  audio: {
    label: 'Audio (speech-to-text) model',
    help: (
      <>
        <p>
          Used by <code>/admin/orchestration/chat/transcribe</code> and{' '}
          <code>/embed/speech-to-text</code> when an operator records voice in an agent that has{' '}
          <code>enableVoiceInput</code> set. Picks which row <code>getAudioProvider()</code> returns
          at runtime — without an override, the runtime falls back to matrix order (
          <code>isDefault DESC, createdAt ASC</code>).
        </p>
        <p>
          Currently supports OpenAI-API-compatible providers (OpenAI, Groq, Together, Fireworks) via
          the shared <code>transcribe()</code> implementation. Providers that don&apos;t expose an
          OpenAI-compatible <code>/v1/audio/transcriptions</code> endpoint require a dedicated
          provider class.
        </p>
        <p>
          Options come from the model matrix — any row with <code>capability: audio</code>. Add one
          in the matrix if the dropdown is empty.
        </p>
      </>
    ),
  },
};

export function DefaultModelsForm({
  settings,
  models,
  providers = [],
  embeddingModels = [],
  audioModels = [],
  wizardMode,
}: DefaultModelsFormProps) {
  const readOnly = useSharedSettingsReadOnly();
  const embeddingPicked = Boolean(settings?.activeEmbeddingModelId);
  const [submitting, setSubmitting] = React.useState(false);
  const [savedAt, setSavedAt] = React.useState<Date | null>(null);

  // The form's source of truth is `defaultModelsStored` — what the
  // operator has actually saved. `defaultModels` (hydrated) is only
  // used to compute the per-slot suggestion shown below an empty
  // dropdown. This makes "I haven't picked anything" visually
  // distinct from "I picked these models".
  const stored = settings?.defaultModelsStored ?? {};
  const hydrated = settings?.defaultModels;

  // Audio uses a `${providerSlug}::${modelId}` composite at the wire
  // level, but pre-composite installs may have a bare model id stored.
  // The dropdown options are always composite, so a legacy value would
  // never match an option and the Select would silently show its
  // placeholder. Resolve the composite at load time by looking up the
  // matrix row whose `model` matches the stored id. If multiple rows
  // match (two providers with the same id) we pick the first, matching
  // the legacy resolver's arbitrary-but-deterministic choice.
  const normalizedStoredAudio = React.useMemo(() => {
    const raw = stored.audio ?? '';
    if (!raw) return '';
    const parsed = parseAudioDefault(raw);
    if (parsed?.providerSlug) return raw;
    const match = audioModels.find((m) => m.model === (parsed?.modelId ?? raw));
    // No row offers it: kept as stored, so the form shows it as wrong (t-1283).
    return match ? formatAudioDefault(match.providerSlug, match.model) : raw;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings, audioModels]);

  const defaults: SettingsFormData = React.useMemo(
    () => ({
      routing: stored.routing ?? '',
      chat: stored.chat ?? '',
      reasoning: stored.reasoning ?? '',
      embeddings: stored.embeddings ?? '',
      audio: normalizedStoredAudio,
    }),
    // `stored` is rebuilt every render from `settings`; depend on the
    // parent's identity to avoid the useMemo running every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [settings, normalizedStoredAudio]
  );

  const {
    control,
    handleSubmit,
    reset,
    setValue,
    setError,
    formState: { errors, isDirty },
  } = useForm<SettingsFormData>({
    resolver: zodResolver(settingsFormSchema),
    defaultValues: defaults,
  });

  React.useEffect(() => {
    reset(defaults);
  }, [defaults, reset]);

  const save = useSaveFailure({
    fallback: 'Could not save settings. Try again in a moment.',
    fields: SERVER_FIELDS,
    setError,
    errors,
  });

  // Configured-provider gate. The form refuses to show dropdowns when
  // there are no providers — the operator can't pick a model that
  // belongs to a provider Sunrise can't reach.
  const configuredProviderSlugs = React.useMemo(
    () => new Set(providers.filter((p) => p.isActive).map((p) => p.slug)),
    [providers]
  );
  const hasAnyProvider = configuredProviderSlugs.size > 0;

  // Chat / routing / reasoning dropdowns are filtered to models whose
  // provider is configured. Showing GPT models when only Anthropic is
  // wired up would be misleading.
  const chatLikeOptions = React.useMemo(
    () => (models ?? []).filter((m) => configuredProviderSlugs.has(m.provider)),
    [models, configuredProviderSlugs]
  );

  // Embeddings is sourced from a different registry (only models that
  // can actually embed). We map it onto the same shape the SelectItem
  // expects so the JSX below stays uniform.
  const embeddingOptions = React.useMemo(
    () =>
      embeddingModels
        // EmbeddingModelSummary.provider is the display name; the
        // configured set is keyed by slug. We compare against the model's
        // bare `model` id is fine for display, but we filter using a
        // case-insensitive provider-name match against the configured
        // provider names rather than slugs to keep the join honest.
        .filter((m) => {
          const matchSlug = providers.some(
            (p) => p.isActive && (p.slug === m.provider.toLowerCase() || p.name === m.provider)
          );
          return matchSlug;
        })
        .map((m) => ({
          id: m.model,
          label: `${m.name} (${m.provider})`,
        })),
    [embeddingModels, providers]
  );

  // Audio is matrix-driven: rows come from /provider-models?capability=audio.
  // Scope to configured-active providers — listing OpenAI's whisper-1
  // when OpenAI isn't wired up would be misleading.
  //
  // The option `id` is the composite `${providerSlug}::${modelId}`
  // (see `lib/orchestration/llm/audio-default.ts`) because the schema
  // allows two providers to register the same modelId (e.g. OpenAI
  // and Groq both have a `whisper-1`). Without the provider in the
  // stored value, the PATCH validator and runtime resolver would pick
  // whichever row Prisma returned first, ignoring the operator's
  // choice. The label still shows the provider for the human reader.
  const audioOptions = React.useMemo(
    () =>
      audioModels
        .filter((m) => configuredProviderSlugs.has(m.providerSlug))
        .map((m) => ({
          id: formatAudioDefault(m.providerSlug, m.model),
          label: `${m.name} (${m.providerSlug})`,
        })),
    [audioModels, configuredProviderSlugs]
  );

  /**
   * Render the dropdown + suggestion footer for a single task slot.
   * Extracted as a closure so the settings page (flat single grid) and
   * the wizard (Required/Optional split) can each call it without
   * duplicating the option-resolution / Controller wiring. Returns the
   * full per-row JSX including the label, Select, and footer.
   */
  const renderTaskSlot = (task: TaskType): React.ReactElement => {
    const isEmbeddings = task === 'embeddings';
    const isAudio = task === 'audio';
    // Chat, routing and reasoning options are model pins (§136 t-1068):
    // `provider::model`, so OpenAI's `gpt-4o` and Azure's are two options
    // and saving one names its provider. The label names the provider for
    // the same reason.
    const pinnedOptions = isEmbeddings
      ? embeddingOptions.map((e) => ({ id: e.id, label: e.label }))
      : isAudio
        ? audioOptions
        : chatLikeOptions.map((m) => ({
            id: formatModelPin(m.provider, m.id),
            label: `${m.name} (${m.provider}, ${m.tier})`,
          }));
    // A saved value no option matches is shown as itself, so the dropdown
    // never reads as empty while something is saved: a bare model id saved
    // before pins named their provider (not matched to a provider's model by
    // guess), or a pair no active provider offers (its provider not set up, or
    // its model turned off). It stays saved until an
    // administrator picks a model. One whose model no option offers at all is
    // marked as wrong too: a speech model saved as the chat default, say, which
    // a save of another row used to store unasked (t-1283).
    const storedValue = defaults[task];
    const storedPin = parseModelPin(storedValue);
    const unlisted =
      storedPin !== null && !pinnedOptions.some((o) => o.id === storedValue) ? storedPin : null;
    const wrong =
      unlisted !== null &&
      !(
        unlisted.providerSlug === null &&
        pinnedOptions.some((o) => pinModelId(o.id) === unlisted.modelId)
      );
    const unlistedOption =
      unlisted === null
        ? null
        : {
            id: storedValue,
            label:
              unlisted.providerSlug !== null
                ? `${unlisted.modelId} (${unlisted.providerSlug}, not offered by an active provider)`
                : wrong
                  ? `${storedValue} (not offered by an active provider)`
                  : `${storedValue} (by model id, no provider)`,
          };
    const optionsForTask = unlistedOption ? [unlistedOption, ...pinnedOptions] : pinnedOptions;
    // Drop suggestions that aren't actually in the dropdown for this
    // slot — e.g. a chat-tier model proposed for embeddings. Showing
    // "Suggested: gpt-4o-mini" when gpt-4o-mini isn't in the embeddings
    // dropdown is misleading and the "Use suggestion" button is already
    // a no-op for those ids. The system suggests a bare model id; it is
    // offered as the one pinned option with that id, and not at all when
    // two providers offer it, since which one it meant cannot be told.
    const rawSuggested = hydrated?.[task] ?? '';
    const suggestionMatches = pinnedOptions.filter(
      (o) => o.id === rawSuggested || pinModelId(o.id) === rawSuggested
    );
    const suggested = suggestionMatches.length === 1 ? suggestionMatches[0].id : '';
    const suggestedLabel = optionsForTask.find((o) => o.id === suggested)?.label ?? suggested;

    return (
      <div key={task} className="space-y-1.5">
        <Label htmlFor={`model-${task}`} className="flex items-center gap-1">
          {TASK_LABELS[task].label}
          <FieldHelp title={TASK_LABELS[task].label}>{TASK_LABELS[task].help}</FieldHelp>
        </Label>
        <Controller
          name={task}
          control={control}
          render={({ field }) => {
            const isStored = field.value !== '';
            return (
              <>
                <Select
                  value={field.value || undefined}
                  onValueChange={field.onChange}
                  disabled={optionsForTask.length === 0}
                >
                  <SelectTrigger id={`model-${task}`}>
                    <SelectValue placeholder="Not set — pick a model" />
                  </SelectTrigger>
                  {/* Cap at 60% of viewport so providers with 20–30+ models
                      (OpenAI, OpenRouter, etc.) still scroll on shorter
                      screens. The primitive's default available-height only
                      covers space below the trigger; mid-page selectors on
                      short monitors need a tighter, viewport-relative cap. */}
                  <SelectContent className="max-h-[60vh]">
                    {optionsForTask.length === 0 ? (
                      <SelectItem value="__none" disabled>
                        No options
                      </SelectItem>
                    ) : (
                      optionsForTask.map((o) => (
                        <SelectItem key={o.id} value={o.id}>
                          {o.label}
                        </SelectItem>
                      ))
                    )}
                  </SelectContent>
                </Select>
                {wrong && field.value === storedValue && (
                  <div className="text-tone-warning-foreground flex items-start gap-1.5 text-xs">
                    <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>
                      The saved model is not one of the {TASK_KIND[task]} models your active
                      providers offer, so what uses it may fail. Pick another and save.
                    </span>
                  </div>
                )}
                {/* When the slot has no available options AND nothing is
                    saved, surface a helpful hint instead of the
                    suggestion footer. Embeddings is the most likely
                    case here (Anthropic has no embeddings) but the same
                    UX makes sense for any task. */}
                {!isStored && optionsForTask.length === 0 ? (
                  isEmbeddings ? (
                    <NoEmbeddingProviderHint />
                  ) : isAudio ? (
                    <NoAudioProviderHint />
                  ) : (
                    <NoOptionsHint task={task} />
                  )
                ) : (
                  <SuggestionFooter
                    isStored={isStored}
                    suggested={suggested}
                    suggestedLabel={suggestedLabel}
                    onUseSuggestion={() => {
                      if (suggested && optionsForTask.some((o) => o.id === suggested)) {
                        setValue(task, suggested, {
                          shouldDirty: true,
                          shouldValidate: true,
                        });
                      }
                    }}
                    onClear={() => {
                      setValue(task, '', {
                        shouldDirty: true,
                        shouldValidate: true,
                      });
                    }}
                  />
                )}
              </>
            );
          }}
        />
        {errors[task] && (
          <p className="text-tone-danger-foreground text-xs">{errors[task]?.message as string}</p>
        )}
      </div>
    );
  };

  const onSubmit = async (data: SettingsFormData) => {
    setSubmitting(true);
    try {
      // Wizard mode + pristine form → nothing to save, just advance.
      // The form is pre-filled with the existing settings, so a
      // "Continue" with no edits is a meaningful "I confirm these
      // values" — but there's nothing to PATCH.
      if (wizardMode && !isDirty) {
        wizardMode.onComplete();
        return;
      }
      const parsed = settingsFormSchema.parse(data);
      // Server schema rejects empty strings (`z.string().min(1)`); filter
      // them out so a partial save (e.g. only chat picked, embeddings
      // left blank) doesn't 400 the whole request. The server merges by
      // key, so any slot we omit keeps its existing stored value.
      //
      // Only the slots that differ from what is saved are sent: the server
      // validates each slot it is sent, so re-sending an unchanged one that
      // has since stopped validating (a pinned model turned off, §136
      // t-1068) would refuse a change to another slot. A legacy bare audio
      // value the form shows normalised differs, so it is still rewritten.
      const savedDefaults = settings?.defaultModelsStored ?? {};
      const defaultModels = Object.fromEntries(
        TASK_TYPES.flatMap((task) => {
          const v = parsed[task];
          return v && v.length > 0 && v !== savedDefaults[task] ? [[task, v]] : [];
        })
      );
      const payload = { defaultModels };
      await apiClient.patch<OrchestrationSettings>(API.ADMIN.ORCHESTRATION.SETTINGS, {
        body: payload,
      });
      reset(data);
      setSavedAt(new Date());
      wizardMode?.onComplete();
    } catch (err) {
      save.report(err);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form method="post" noValidate onSubmit={save.submit(handleSubmit(onSubmit, save.invalid))}>
      <Card data-testid="default-models-form">
        <CardHeader className="flex flex-row items-start justify-between gap-4">
          <div>
            <CardTitle className="text-base">Default models</CardTitle>
            <p className="text-muted-foreground mt-1 text-xs">
              Used by system-seeded agents and any agent with an empty <code>provider</code> /{' '}
              <code>model</code> binding. Each task type can pick a different model.
            </p>
          </div>
          {/* Outside the wizard, Save is here: its error sits under it. */}
          <div className="flex max-w-sm shrink-0 flex-col items-end gap-2">
            <div className="flex items-center gap-2">
              {savedAt && !isDirty && (
                <span className="text-muted-foreground flex items-center gap-1 text-xs">
                  <Check className="text-tone-success-foreground h-3 w-3" />
                  Saved
                </span>
              )}
              {/* Wizard mode owns its own Save & Continue button in the
                  card footer, so the header version would be duplicative
                  and confusing about which one advances the flow. */}
              {!wizardMode && <SharedSettingsSaveHint />}
              {!wizardMode && (
                <Button type="submit" size="sm" disabled={readOnly || submitting || !isDirty}>
                  {submitting ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Saving…
                    </>
                  ) : (
                    <>
                      <Save className="mr-2 h-4 w-4" />
                      Save changes
                    </>
                  )}
                </Button>
              )}
            </div>
            {!wizardMode && <SaveError failure={save.failure} />}
          </div>
        </CardHeader>

        <CardContent className="space-y-6">
          {!settings && (
            <div className="bg-tone-warning text-tone-warning-foreground flex items-center gap-2 rounded-md p-3 text-sm">
              <AlertCircle className="h-4 w-4 shrink-0" />
              Settings could not be loaded. The values below may not reflect the current
              configuration. Try refreshing the page.
            </div>
          )}

          {!hasAnyProvider ? (
            <NoProvidersCTA />
          ) : wizardMode ? (
            // Wizard mode: split the 5 task slots into a "Required" and
            // "Optional" pair so a brand-new operator immediately sees
            // which two defaults actually matter for a working install.
            // Settings keeps the flat single-section layout below — the
            // operator on that page is editing existing config and
            // already knows the priority.
            <>
              <TaskSlotGroup
                title="Required"
                description={
                  embeddingPicked
                    ? "Chat powers system-seeded agents (pattern advisor, quiz master, MCP server) and any agent that doesn't pin its own model. The smoke-test step needs it to pass. An embedding model is already chosen; change it under Orchestration → Settings."
                    : "Chat powers system-seeded agents (pattern advisor, quiz master, MCP server) and any agent that doesn't pin its own model. Embeddings powers knowledge-base search. The smoke-test step needs these to pass."
                }
                tasks={
                  embeddingPicked
                    ? REQUIRED_TASKS.filter((task) => task !== 'embeddings')
                    : REQUIRED_TASKS
                }
                renderSlot={renderTaskSlot}
              />
              <TaskSlotGroup
                title="Optional"
                description="Routing falls back to the chat default if unset, and nothing built in uses reasoning yet. Audio is only used by agents with voice input enabled. Leave any of these blank — you can fill them in later from Settings → Default models."
                tasks={OPTIONAL_TASKS}
                renderSlot={renderTaskSlot}
              />
            </>
          ) : (
            <section className="space-y-4">
              <h3 className="text-sm font-semibold">Default model assignments</h3>
              <p className="text-muted-foreground text-xs">
                The chat model is required: system-seeded agents and any agent with an empty{' '}
                <code>provider</code>/<code>model</code> binding refuse to run without it. An unset
                row stays unset until you pick a model or click <em>Use suggestion</em>.
              </p>
              <div className="grid gap-4 sm:grid-cols-2">{SETTINGS_TASKS.map(renderTaskSlot)}</div>
            </section>
          )}

          {wizardMode && (
            <WizardFooter
              failure={save.failure}
              submitting={submitting}
              isDirty={isDirty}
              chatPicked={!!stored.chat}
              embeddingsPicked={embeddingPicked || !!stored.embeddings}
              hasAnyProvider={hasAnyProvider}
            />
          )}
        </CardContent>
      </Card>
    </form>
  );
}

/**
 * Bottom-of-card action row for wizard mode. Mirrors the wizard's
 * "Continue" affordance for the provider and smoke-test steps — same
 * shape, same right-aligned placement — so the operator's eye lands in
 * the same spot on every step.
 *
 * The button is a single submit trigger: if the form is dirty it saves
 * + advances; if it's pristine it just advances (the values are already
 * persisted from a prior session or the env-detect auto-write).
 */
function WizardFooter({
  failure,
  submitting,
  isDirty,
  chatPicked,
  embeddingsPicked,
  hasAnyProvider,
}: {
  failure: SaveFailure<keyof SettingsFormData> | null;
  submitting: boolean;
  isDirty: boolean;
  chatPicked: boolean;
  embeddingsPicked: boolean;
  hasAnyProvider: boolean;
}): React.ReactElement {
  const missingMinimums: string[] = [];
  if (!chatPicked) missingMinimums.push('a chat model');
  if (!embeddingsPicked) missingMinimums.push('an embeddings model');

  return (
    <div className="space-y-3 border-t pt-4">
      {hasAnyProvider && missingMinimums.length > 0 && (
        <div className="text-tone-warning-foreground flex items-start gap-2 text-xs">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>
            For full functionality we recommend picking {missingMinimums.join(' and ')}. You can
            still continue and set this later under Orchestration → Settings.
          </span>
        </div>
      )}
      <SaveError failure={failure} />
      <div className="flex justify-end">
        <Button type="submit" size="sm" disabled={submitting}>
          {submitting ? (
            <>
              <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
              Saving…
            </>
          ) : isDirty ? (
            <>
              <Save className="mr-2 h-4 w-4" aria-hidden="true" />
              Save &amp; continue
            </>
          ) : (
            'Continue'
          )}
        </Button>
      </div>
    </div>
  );
}

/**
 * Wizard-mode section that wraps a labelled group of task slots
 * (Required or Optional). Same 2-column grid the flat settings layout
 * uses inside, so a slot rendered here is visually identical to one
 * rendered on the settings page — the only difference is the heading +
 * description band above the grid.
 */
function TaskSlotGroup({
  title,
  description,
  tasks,
  renderSlot,
}: {
  title: string;
  description: string;
  tasks: readonly TaskType[];
  renderSlot: (task: TaskType) => React.ReactElement;
}): React.ReactElement {
  return (
    <section className="space-y-3">
      <div className="space-y-1">
        <h3 className="text-sm font-semibold">{title}</h3>
        <p className="text-muted-foreground text-xs">{description}</p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">{tasks.map(renderSlot)}</div>
    </section>
  );
}

/**
 * Per-slot footer below each task dropdown:
 *
 *   - When the operator hasn't saved a value (`isStored: false`), show
 *     the system's computed suggestion plus a "Use suggestion" button
 *     that commits the suggestion as a saved value (marks the form
 *     dirty so Save lights up).
 *
 *   - When the operator has saved a value (`isStored: true`), show
 *     a small "Clear" link that drops the saved override and falls
 *     back to the system suggestion at runtime.
 *
 * Keeps the "saved" vs "auto" distinction visible so operators don't
 * mistake a hydrated suggestion for a deliberate selection.
 */
function SuggestionFooter({
  isStored,
  suggested,
  suggestedLabel,
  onUseSuggestion,
  onClear,
}: {
  isStored: boolean;
  suggested: string;
  suggestedLabel: string;
  onUseSuggestion: () => void;
  onClear: () => void;
}): React.ReactElement {
  if (isStored) {
    return (
      <div className="flex items-center gap-2 text-xs">
        <Check className="text-tone-success-foreground h-3 w-3" aria-hidden="true" />
        <span className="text-muted-foreground">Saved override.</span>
        <button
          type="button"
          onClick={onClear}
          className="text-primary underline-offset-2 hover:underline"
        >
          Clear (use suggestion)
        </button>
      </div>
    );
  }

  if (!suggested) {
    return (
      <div className="text-muted-foreground text-xs italic">
        No suggestion available — pick a model from the dropdown.
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span className="text-muted-foreground">
        Suggested: <code className="bg-muted/60 rounded px-1 py-0.5">{suggestedLabel}</code>
      </span>
      <button
        type="button"
        onClick={onUseSuggestion}
        className="text-primary underline-offset-2 hover:underline"
      >
        Use suggestion
      </button>
    </div>
  );
}

/**
 * Card-style empty state shown when zero providers are configured. The
 * defaults form is non-functional in that state — operators must wire
 * a provider first. Linking back to the providers list (and the setup
 * wizard via the dashboard) keeps the path forward obvious.
 */
function NoProvidersCTA(): React.ReactElement {
  return (
    <div className="border-primary/30 bg-primary/5 dark:bg-primary/10 flex items-start gap-3 rounded-md border p-4 text-sm">
      <Sparkles className="text-primary mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
      <div className="space-y-2">
        <p className="font-medium">No providers configured yet</p>
        <p className="text-muted-foreground">
          Default model assignments need at least one configured provider — the dropdowns would
          otherwise list models Sunrise can&apos;t actually reach. Configure a provider first and
          come back here to pick defaults.
        </p>
        <div className="flex flex-wrap gap-2 pt-1">
          <Button asChild size="sm">
            <Link href="/admin/orchestration/providers">Open Providers</Link>
          </Button>
          <Button asChild size="sm" variant="outline">
            <Link href="/admin/orchestration">Run setup wizard</Link>
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * Inline footer for the embeddings dropdown when none of the
 * configured providers offer embedding models. Anthropic, Groq,
 * Together, Fireworks, etc. fall in this bucket — the operator needs
 * to add Voyage AI, OpenAI, Google, Mistral, or local Ollama for
 * knowledge-base vector search to work.
 */
function NoEmbeddingProviderHint(): React.ReactElement {
  return (
    <div className="text-tone-warning-foreground flex items-start gap-1.5 text-xs">
      <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
      <span>
        None of your configured providers offer embeddings. Add Voyage AI, OpenAI, Google, Mistral,
        or local Ollama before saving an embeddings default.
      </span>
    </div>
  );
}

/**
 * Inline footer for the audio dropdown when no audio-capable matrix
 * rows exist for the configured providers. Audio support is matrix-
 * driven — the operator has to seed a row with `capability: audio` in
 * the provider-models matrix before the dropdown can offer anything.
 * Most common reason in practice: voice input enabled but no Whisper-
 * style row added for OpenAI / Groq yet.
 */
function NoAudioProviderHint(): React.ReactElement {
  return (
    <div className="text-tone-warning-foreground flex items-start gap-1.5 text-xs">
      <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
      <span>
        No audio model in the matrix for your configured providers. Add a row with{' '}
        <code>capability: audio</code> (e.g. OpenAI <code>whisper-1</code> or Groq{' '}
        <code>whisper-large-v3</code>) in the model matrix before enabling voice input on agents.
      </span>
    </div>
  );
}

/**
 * Generic "no options" hint for chat / routing / reasoning when the
 * registry returns nothing matching the configured providers (e.g.
 * the OpenRouter cache is cold and only the matrix-seeded models are
 * available, but the operator's configured provider isn't represented
 * in either).
 */
function NoOptionsHint({ task }: { task: TaskType }): React.ReactElement {
  return (
    <div className="text-muted-foreground flex items-start gap-1.5 text-xs italic">
      No {task} models available for the configured providers — try refreshing the model registry or
      configuring a different provider.
    </div>
  );
}
