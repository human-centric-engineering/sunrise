'use client';

/**
 * Claim a subdomain for this organisation (§140 t-1137).
 *
 * Posts to `POST /api/v1/orgs/[id]/subdomains`. The API applies the name
 * rules (`lib/tenancy/subdomains.ts`); this form only requires something
 * typed. A refusal names its reason class only (`not_allowed`, `taken`,
 * `not_available_yet`, never which list matched), and the form says what
 * each means in plain words. A name sent to review is claimed, and the form
 * says it will not open the org's pages until platform staff approve it.
 */

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { FieldHelp } from '@/components/ui/field-help';
import { FormError, SaveError } from '@/components/forms/form-error';
import { apiClient, APIClientError } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { useSaveFailure } from '@/lib/hooks/use-save-failure';
import { subdomainNameInputSchema } from '@/lib/validations/tenancy';

type DomainsT = ReturnType<typeof useTranslations<'admin.domains'>>;

/**
 * What a refused claim means, in the catalogue's words, or `null` for a
 * failure the server's own message (or the fallback) should describe.
 */
export function claimRefusalMessage(err: unknown, t: DomainsT): string | null {
  if (!(err instanceof APIClientError)) return null;
  if (err.status === 429) return t('refused.rateLimited');
  if (err.code === 'SUBDOMAIN_ALREADY_HELD') return t('refused.alreadyHeld');
  if (err.code === 'SUBDOMAIN_LIMIT_REACHED') {
    const limit = err.details?.limit;
    return typeof limit === 'number' ? t('refused.limitReached', { limit }) : null;
  }
  if (err.code !== 'SUBDOMAIN_UNAVAILABLE') return null;
  switch (err.details?.reason) {
    case 'not_allowed':
      return t('refused.notAllowed');
    case 'taken':
      return t('refused.taken');
    case 'not_available_yet':
      return t('refused.notAvailableYet');
    default:
      return null;
  }
}

/** What `POST /api/v1/orgs/[id]/subdomains` answers, as far as the form reads it. */
const claimResultSchema = z.object({
  subdomain: z.object({ name: z.string(), status: z.enum(['LIVE', 'HELD_FOR_REVIEW']) }),
  reclaimed: z.boolean(),
});

export interface SubdomainClaimFormProps {
  orgId: string;
}

export function SubdomainClaimForm({ orgId }: SubdomainClaimFormProps) {
  const t = useTranslations('admin.domains');
  const router = useRouter();
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const schema = useMemo(
    () => z.object({ name: subdomainNameInputSchema.trim().min(1, t('claim.required')) }),
    [t]
  );

  const {
    register,
    handleSubmit,
    setError,
    reset,
    formState: { errors },
  } = useForm<{ name: string }>({
    resolver: zodResolver(schema),
    mode: 'onTouched',
    defaultValues: { name: '' },
  });
  const save = useSaveFailure({
    fallback: t('claim.failed'),
    fields: { name: 'name' } as const,
    setError,
    errors,
  });

  const onSubmit = async ({ name }: { name: string }) => {
    setSubmitting(true);
    setNotice(null);
    try {
      const result = claimResultSchema.safeParse(
        await apiClient.post(API.ORGS.subdomains(orgId), { body: { name } })
      );
      if (result.success) {
        const claimed = result.data.subdomain;
        setNotice(
          claimed.status === 'HELD_FOR_REVIEW'
            ? t('claim.awaitingReview', { name: claimed.name })
            : result.data.reclaimed
              ? t('claim.reclaimed', { name: claimed.name })
              : t('claim.claimed', { name: claimed.name })
        );
      }
      reset();
      router.refresh();
    } catch (err) {
      const refusal = claimRefusalMessage(err, t);
      if (refusal) save.show(refusal);
      else save.report(err);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form
      method="post"
      onSubmit={save.submit(handleSubmit(onSubmit, save.invalid))}
      className="space-y-3"
      noValidate
    >
      <h2 className="text-base font-semibold">{t('claim.title')}</h2>
      <div className="max-w-sm space-y-2">
        <Label htmlFor="subdomain-name" className="flex items-center gap-1">
          {t('claim.name')}{' '}
          <FieldHelp title={t('claim.helpTitle')}>
            <p>{t('claim.helpFormat')}</p>
            <p className="mt-2">{t('claim.helpReserved')}</p>
            <p className="mt-2">{t('claim.helpReview')}</p>
            <p className="mt-2">{t('claim.helpReclaim')}</p>
          </FieldHelp>
        </Label>
        <Input
          id="subdomain-name"
          autoComplete="off"
          spellCheck={false}
          placeholder={t('claim.placeholder')}
          {...register('name')}
        />
        <FormError message={errors.name?.message} />
      </div>
      <Button type="submit" disabled={submitting}>
        {submitting ? t('claim.claiming') : t('claim.submit')}
      </Button>
      <SaveError failure={save.failure} />
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
    </form>
  );
}
