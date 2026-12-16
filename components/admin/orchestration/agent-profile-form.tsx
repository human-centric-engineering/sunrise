'use client';

/**
 * AgentProfileForm
 *
 * Shared create / edit form for `AiAgentProfile`. Raw RHF + Zod with a
 * sticky action bar; every non-trivial field is wrapped in `<FieldHelp>`
 * per `.context/ui/contextual-help.md`.
 *
 * Profiles supply default text for three inheritable agent fields —
 * persona, brand voice, guardrails. An agent attached to the profile
 * picks each field up unless it sets its own value (mode='override') or
 * appends to it (mode='append'). Composition order in the rendered
 * system prompt is fixed by `composeSections`:
 *
 *   [Persona] -> systemInstructions -> [Guardrails] -> [Brand Voice]
 */

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { z } from 'zod';
import { Check, Loader2, Save } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  SharedSettingsSaveHint,
  useSharedSettingsReadOnly,
} from '@/components/admin/shared-settings-access';
import { SaveError } from '@/components/forms/form-error';
import { FieldHelp } from '@/components/ui/field-help';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { agentProfileFormSchema } from '@/lib/validations/orchestration';
import { useSaveFailure } from '@/lib/hooks/use-save-failure';
import { useTimeout } from '@/lib/hooks/use-timeout';
import { SectionCard } from '@/components/admin/page-parts/section-card';

export interface AgentProfileRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  persona: string | null;
  brandVoiceInstructions: string | null;
  guardrails: string | null;
  /** Optional summary returned by the list/detail endpoints. */
  agents?: { id: string; slug: string; name: string; isActive: boolean }[];
  /** Agents in other orgs inheriting from the profile: counted, never listed (t-731). */
  otherOrgAgentCount?: number;
  agentCount?: number;
}

type FormData = z.infer<typeof agentProfileFormSchema>;

interface Props {
  mode: 'create' | 'edit';
  profile?: AgentProfileRow;
}

/**
 * Server path → the field that shows its message. Every field renders
 * `errors.x`; any other path joins the summary by Save
 * (`.context/ui/form-errors.md`).
 */
const SERVER_FIELDS: Partial<Record<string, keyof FormData>> = {
  name: 'name',
  slug: 'slug',
  description: 'description',
  persona: 'persona',
  brandVoiceInstructions: 'brandVoiceInstructions',
  guardrails: 'guardrails',
};

function deriveSlug(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
}

export function AgentProfileForm({ mode, profile }: Props) {
  const readOnly = useSharedSettingsReadOnly();
  // English-only (#1450): the console stays English, catalogued so an app can reword the tenant.
  const tEn = useTranslations('englishOnly.orchestration.otherOrgs');
  const router = useRouter();
  const schedule = useTimeout();
  const isEdit = mode === 'edit';

  const [submitting, setSubmitting] = useState(false);
  const [saved, setSaved] = useState(false);
  const [slugTouched, setSlugTouched] = useState(isEdit);

  const {
    register,
    handleSubmit,
    setValue,
    setError,
    watch,
    formState: { errors },
  } = useForm<FormData>({
    resolver: zodResolver(agentProfileFormSchema),
    mode: 'onTouched',
    defaultValues: {
      name: profile?.name ?? '',
      slug: profile?.slug ?? '',
      description: profile?.description ?? '',
      persona: profile?.persona ?? '',
      brandVoiceInstructions: profile?.brandVoiceInstructions ?? '',
      guardrails: profile?.guardrails ?? '',
    },
  });

  const save = useSaveFailure({
    fallback: 'Could not save the profile. Try again in a moment.',
    fields: SERVER_FIELDS,
    setError,
    errors,
  });

  const nameValue = watch('name');

  // Auto-derive the slug from the name on create, until the operator
  // edits the slug input explicitly.
  function onNameChange(e: React.ChangeEvent<HTMLInputElement>) {
    const value = e.target.value;
    setValue('name', value, { shouldValidate: true });
    if (!isEdit && !slugTouched) {
      setValue('slug', deriveSlug(value), { shouldValidate: true });
    }
  }

  const onSubmit = async (data: FormData) => {
    setSubmitting(true);
    setSaved(false);

    // Trim and normalise empty strings to null for nullable text fields.
    const payload = {
      name: data.name,
      ...(isEdit ? {} : { slug: data.slug }),
      description: data.description?.trim() ? data.description.trim() : null,
      persona: data.persona?.trim() ? data.persona : null,
      brandVoiceInstructions: data.brandVoiceInstructions?.trim()
        ? data.brandVoiceInstructions
        : null,
      guardrails: data.guardrails?.trim() ? data.guardrails : null,
    };

    try {
      if (isEdit && profile) {
        await apiClient.patch<AgentProfileRow>(
          API.ADMIN.ORCHESTRATION.agentProfileById(profile.id),
          {
            body: payload,
          }
        );
        setSaved(true);
        schedule(() => setSaved(false), 2500);
      } else {
        const created = await apiClient.post<AgentProfileRow>(
          API.ADMIN.ORCHESTRATION.AGENT_PROFILES,
          { body: payload }
        );
        router.push(`/admin/orchestration/agent-profiles/${created.id}`);
      }
    } catch (err) {
      save.report(err);
    } finally {
      setSubmitting(false);
    }
  };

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
          <div>
            {isEdit && profile?.slug && (
              <p className="text-muted-foreground font-mono text-xs">{profile.slug}</p>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" asChild>
              <Link href="/admin/orchestration/agent-profiles">Cancel</Link>
            </Button>
            <SharedSettingsSaveHint />
            <Button type="submit" disabled={readOnly || submitting || saved}>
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
                  {isEdit ? 'Save changes' : 'Create profile'}
                </>
              )}
            </Button>
          </div>
        </div>
        <SaveError failure={save.failure} />
      </div>

      <SectionCard as="div">
        <div className="space-y-6">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <Label htmlFor="profile-name">
                Name{' '}
                <FieldHelp title="Profile name">
                  A short label, shown in the agent form&apos;s profile dropdown. Example:
                  &ldquo;Support team&rdquo;, &ldquo;VIP concierge&rdquo;.
                </FieldHelp>
              </Label>
              <Input
                id="profile-name"
                {...register('name')}
                value={nameValue}
                onChange={onNameChange}
                placeholder="e.g. Support team"
                aria-invalid={!!errors.name}
              />
              {errors.name && (
                <p className="text-tone-danger-foreground mt-1 text-xs">{errors.name.message}</p>
              )}
            </div>

            <div>
              <Label htmlFor="profile-slug">
                Slug{' '}
                <FieldHelp title="URL identifier">
                  Lowercase identifier used in admin URLs. Auto-derived from the name on create;
                  fixed after creation (rename = new profile + re-point agents).
                </FieldHelp>
              </Label>
              <Input
                id="profile-slug"
                {...register('slug')}
                onChange={(e) => {
                  setSlugTouched(true);
                  setValue('slug', e.target.value, { shouldValidate: true });
                }}
                disabled={isEdit}
                placeholder="support-team"
                className="font-mono"
                aria-invalid={!!errors.slug}
              />
              {errors.slug && (
                <p className="text-tone-danger-foreground mt-1 text-xs">{errors.slug.message}</p>
              )}
            </div>
          </div>

          <div>
            <Label htmlFor="profile-description">
              Description{' '}
              <FieldHelp title="Internal note">
                Optional one-liner describing who this profile is for. Operator-facing only — never
                sent to the LLM.
              </FieldHelp>
            </Label>
            <Input
              id="profile-description"
              {...register('description')}
              placeholder="Shared persona / voice / guardrails for the support team"
              aria-invalid={!!errors.description}
            />
            {errors.description && (
              <p className="text-tone-danger-foreground mt-1 text-xs">
                {errors.description.message}
              </p>
            )}
          </div>

          <div>
            <Label htmlFor="profile-persona">
              Persona{' '}
              <FieldHelp title="Who the agent is">
                Identity, role, perspective, backstory. Composed into the LLM&apos;s system message
                under a <code>[Persona]</code> header before the agent&apos;s instructions. Example:
                &ldquo;You are Sky, a calm senior support specialist with five years of SaaS
                experience.&rdquo; Up to 10 000 characters.
              </FieldHelp>
            </Label>
            <Textarea
              id="profile-persona"
              {...register('persona')}
              rows={6}
              placeholder="You are Sky, a calm senior support specialist..."
              aria-invalid={!!errors.persona}
            />
            {errors.persona && (
              <p className="text-tone-danger-foreground mt-1 text-xs">{errors.persona.message}</p>
            )}
          </div>

          <div>
            <Label htmlFor="profile-voice">
              Brand voice{' '}
              <FieldHelp title="How the agent should sound">
                Tone, register, style — adjectives and short rules. Composed under a{' '}
                <code>[Brand Voice]</code> header at the end of the system message so it stays close
                to the model&apos;s working window. Example: &ldquo;Friendly, concise, never use
                jargon; address users by their first name when known.&rdquo;
              </FieldHelp>
            </Label>
            <Textarea
              id="profile-voice"
              {...register('brandVoiceInstructions')}
              rows={5}
              placeholder="Friendly, concise, never use jargon..."
              aria-invalid={!!errors.brandVoiceInstructions}
            />
            {errors.brandVoiceInstructions && (
              <p className="text-tone-danger-foreground mt-1 text-xs">
                {errors.brandVoiceInstructions.message}
              </p>
            )}
          </div>

          <div>
            <Label htmlFor="profile-guardrails">
              Guardrails{' '}
              <FieldHelp title="What the agent must not do">
                Refusals, escalation triggers, topic boundaries. Composed under a{' '}
                <code>[Guardrails]</code> header after instructions. Example: &ldquo;Never give
                medical or legal advice. Escalate billing disputes over $500 to a human.&rdquo; This
                is in-prompt steering — for hard enforcement use the workflow guard step.
              </FieldHelp>
            </Label>
            <Textarea
              id="profile-guardrails"
              {...register('guardrails')}
              rows={5}
              placeholder="Never give medical or legal advice..."
              aria-invalid={!!errors.guardrails}
            />
            {errors.guardrails && (
              <p className="text-tone-danger-foreground mt-1 text-xs">
                {errors.guardrails.message}
              </p>
            )}
          </div>

          {isEdit &&
            ((profile?.agents?.length ?? 0) > 0 || (profile?.otherOrgAgentCount ?? 0) > 0) && (
              <div className="rounded-md border p-4">
                {(profile?.agents?.length ?? 0) > 0 ? (
                  <>
                    <h2 className="text-sm font-medium">
                      Agents using this profile ({profile?.agents?.length ?? 0})
                    </h2>
                    <p className="text-muted-foreground mt-1 text-xs">
                      Changes here affect any inheriting field on each of these agents.
                    </p>
                    <ul className="mt-3 space-y-1 text-sm">
                      {(profile?.agents ?? []).map((a) => (
                        <li key={a.id}>
                          <Link
                            href={`/admin/orchestration/agents/${a.id}/edit`}
                            className="hover:underline"
                          >
                            {a.name}
                          </Link>{' '}
                          <span className="text-muted-foreground font-mono text-xs">
                            ({a.slug})
                          </span>
                          {!a.isActive && (
                            <span className="text-muted-foreground ml-2 text-xs">(inactive)</span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <h2 className="text-sm font-medium">Agents using this profile</h2>
                )}
                {(profile?.otherOrgAgentCount ?? 0) > 0 && (
                  <p className="text-tone-warning-foreground mt-3 text-xs">
                    {tEn('otherOrgAgents', {
                      also: (profile?.agents?.length ?? 0) > 0 ? 'yes' : 'no',
                      count: profile?.otherOrgAgentCount ?? 0,
                    })}
                  </p>
                )}
              </div>
            )}
        </div>
      </SectionCard>
    </form>
  );
}
