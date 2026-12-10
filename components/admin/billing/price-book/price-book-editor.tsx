'use client';

/**
 * PriceBookEditor — the draft price list, edited (§144 t-1223, design C2).
 *
 * One long form over `PATCH /api/v1/admin/billing/price-book/[id]`, with
 * Save draft and Publish… at the top and the bottom. Sections follow how the
 * app charges (`charging`): what a unit or a dollar is worth, tiers, the fee
 * on an org's own keys (when charged), token rates (per native token only),
 * packs and plan allowances (prepaid only). A field that differs from the
 * version the draft started from says what it was there.
 *
 * Every amount is kept as the text typed and converted to the stored whole
 * number by string arithmetic (`editor-values.ts`). The form checks only that
 * each value is a number the content can hold; a draft saves with what
 * publishing would refuse, and the server's list of those (`problems`) shows
 * above the bottom buttons. Publish… saves unsaved changes first, then opens
 * the confirmation.
 */

import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { useFieldArray, useForm, useWatch, type Control } from 'react-hook-form';
import { useTranslations } from 'next-intl';

import { PublishDialog } from '@/components/admin/billing/price-book/publish-dialog';
import {
  allowancePlanKeys,
  contentToValues,
  editorSchema,
  emptyPack,
  sectionsFor,
  valuesToContent,
  type EditorErrorKey,
  type EditorValues,
} from '@/components/admin/billing/price-book/editor-values';
import {
  balanceKeysOf,
  changeLabels,
  describeChange,
  describeProblemPath,
  formatChangeValue,
  keyName,
  isWholeItem,
  namedRefusal,
  type PriceBookProblem,
  type PriceBookT,
  type StaffChargingView,
} from '@/components/admin/billing/price-book/price-book-view';
import { SaveError } from '@/components/forms/form-error';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { FieldHelp } from '@/components/ui/field-help';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { changeAt, diffPriceBooks, type PriceBookChange } from '@/lib/billing/price-book-diff';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';
import type { PriceBookContentWire } from '@/lib/validations/price-book';

/**
 * The token rates table's model field is at least wide enough for a 30
 * character id in its own monospace face, with the field's padding (t-1226):
 * staff must get the id exactly right, so it must read in full. The table
 * scrolls inside its box at phone width rather than squeeze it.
 */
export const MODEL_FIELD_MIN_WIDTH = 'calc(30ch + 2rem)';

/** The version the draft started from: what its fields are compared with. */
export interface BaseVersion {
  number: number;
  effectiveFrom: string;
  /**
   * Its content, to compare with; null when it could not be read (an older
   * schema, a failed read). The number and date still hold: they name the
   * version this one follows.
   */
  content: PriceBookContentWire | null;
}

export interface PriceBookEditorProps {
  draftId: string;
  content: PriceBookContentWire;
  charging: StaffChargingView;
  /** The latest published version, which the draft started from; null when none is. */
  base: BaseVersion | null;
  /** What publishing would refuse, as the server checked the saved draft. */
  problems: readonly PriceBookProblem[];
  /** The models in use with no rate in the saved draft; null unless the app prices per token. */
  modelsWithoutRate: readonly string[] | null;
  /** When the draft was last saved (ISO). */
  savedAt: string;
  /** Whether this viewer may change the price list (false from a customer's org). */
  mayChange: boolean;
}

/** "Changed: 20% in version 5", beside a field that moved. */
function Changed({
  change,
  baseNumber,
  ctx,
}: {
  change: PriceBookChange | undefined;
  baseNumber: number | null;
  ctx: Parameters<typeof formatChangeValue>[2];
}) {
  if (!change || baseNumber === null) return null;
  return (
    <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
      {isWholeItem(change)
        ? ctx.t('editor.newHere')
        : ctx.t('editor.changedFrom', {
            value: formatChangeValue(change, change.before, ctx),
            number: baseNumber,
          })}
    </p>
  );
}

function FieldError({ message }: { message: string | undefined }) {
  if (!message) return null;
  return <p className="text-destructive mt-1 text-xs">{message}</p>;
}

export function PriceBookEditor({
  draftId,
  content,
  charging,
  base,
  problems,
  modelsWithoutRate,
  savedAt: initialSavedAt,
  mayChange,
}: PriceBookEditorProps) {
  const tRaw = useTranslations('englishOnly.staff.priceBook');
  // Several keys are built from a server path (`rates.${part}`), which the
  // key type cannot name; a key the catalogue lacks fails the component tests.
  const t: PriceBookT = useMemo(
    () => (key, values) => tRaw(key as Parameters<typeof tRaw>[0], values),
    [tRaw]
  );
  const router = useRouter();
  const shown = sectionsFor(charging);
  const balanceKeys = balanceKeysOf(charging);
  const unitName = charging.unit?.plural ?? '';

  const schema = useMemo(
    () => editorSchema((key: EditorErrorKey) => tRaw(`errors.${key}`)),
    [tRaw]
  );
  const defaults = useMemo(() => contentToValues(content, charging), [content, charging]);
  const {
    control,
    register,
    handleSubmit,
    reset,
    setValue,
    formState: { errors, isDirty },
  } = useForm<EditorValues>({
    resolver: zodResolver(schema),
    defaultValues: defaults,
    mode: 'onTouched',
  });
  const tiers = useFieldArray({ control, name: 'tiers' });
  const rates = useFieldArray({ control, name: 'tokenRates' });
  const packs = useFieldArray({ control, name: 'packs' });

  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState(initialSavedAt);
  const [saved, setSaved] = useState<PriceBookContentWire>(content);
  const [openPacks, setOpenPacks] = useState<ReadonlySet<number>>(new Set());
  const [publishing, setPublishing] = useState(false);
  const save = useSaveFailure({
    fallback: t('editor.saveFailed'),
    fields: NO_SERVER_FIELDS,
    errors,
  });

  const watched = useWatch({ control });
  const current = useMemo(() => {
    const parsed = schema.safeParse(watched);
    return parsed.success ? valuesToContent(parsed.data, content, charging) : null;
  }, [watched, schema, content, charging]);
  const live = current ?? saved;
  const changes = useMemo(
    () => (base?.content ? diffPriceBooks(base.content, live) : []),
    [base, live]
  );
  const ctx = useMemo(
    () => ({ charging, t, ...changeLabels(base?.content ?? null, live) }),
    [charging, t, base, live]
  );
  const baseNumber = base?.number ?? null;
  const describePath = (path: string) => describeProblemPath(path, saved, charging, t);

  const persist = async (values: EditorValues): Promise<boolean> => {
    setSaving(true);
    const next = valuesToContent(values, content, charging);
    try {
      await apiClient.patch(API.ADMIN.priceBookVersion(draftId), { body: { content: next } });
      setSaved(next);
      setSavedAt(new Date().toISOString());
      reset(values);
      // The problems list and the models without a rate are the server's.
      router.refresh();
      return true;
    } catch (err) {
      // The server's paths are into what was just sent, not the last save.
      save.report(namedRefusal(err, (path) => describeProblemPath(path, next, charging, t)));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const onSave = save.submit(
    handleSubmit(async (values) => {
      await persist(values);
    }, save.invalid)
  );
  const onPublish = save.submit(
    handleSubmit(async (values) => {
      if (isDirty && !(await persist(values))) return;
      setPublishing(true);
    }, save.invalid)
  );

  // A field inside a closed pack opens it, so the focus can reach it.
  const revealFields = (fields: string[]) => {
    const indices = fields.flatMap((field) => {
      const match = /^packs\.(\d+)\./.exec(field);
      return match ? [Number(match[1])] : [];
    });
    if (indices.length > 0) setOpenPacks((open) => new Set([...open, ...indices]));
  };

  const savedTime = new Date(savedAt).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
  });
  const disabled = !mayChange || saving;

  const buttons = (where: 'top' | 'bottom') => (
    <div className="flex flex-wrap items-center gap-2">
      {where === 'top' && (
        <span className="text-muted-foreground text-xs" data-testid="saved-at">
          {isDirty ? t('editor.unsaved') : t('editor.savedAt', { time: savedTime })}
        </span>
      )}
      <Button type="submit" variant="outline" disabled={disabled}>
        {saving ? t('editor.saving') : t('editor.save')}
      </Button>
      <Button type="button" onClick={(e) => onPublish(e)} disabled={disabled}>
        {t('editor.publish')}
      </Button>
    </div>
  );

  return (
    <>
      <form method="post" noValidate onSubmit={onSave} className="space-y-8">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl font-semibold">{t('editor.title')}</h1>
              <Badge variant="secondary">{t('status.notPublished')}</Badge>
            </div>
            <p className="text-muted-foreground text-sm">
              {base ? t('editor.startedFrom', { number: base.number }) : t('editor.startedEmpty')}{' '}
              {charging.way === 'prepaid_unit'
                ? t('editor.unitIntro', {
                    unit: unitName,
                    currencies: charging.currencies.map((c) => c.toUpperCase()).join(', '),
                  })
                : t('editor.moneyIntro', {
                    currencies: charging.currencies.map((c) => c.toUpperCase()).join(', '),
                  })}
            </p>
          </div>
          {mayChange && buttons('top')}
        </div>

        {/* 1. What a unit (or a dollar of AI cost) is worth. */}
        <section className="space-y-3" aria-labelledby="pb-conversion">
          <h2 id="pb-conversion" className="text-lg font-semibold">
            {charging.way === 'prepaid_unit'
              ? t('sections.unitWorth', { unit: charging.unit?.singular ?? '' })
              : t('sections.conversion')}
          </h2>
          <div className="bg-card grid gap-4 rounded-lg border p-4 sm:grid-cols-2 lg:grid-cols-3">
            {balanceKeys.map((key) => {
              const id = `conversion.${key}`;
              return (
                <div key={key}>
                  <Label htmlFor={id} className="flex items-center gap-1.5">
                    {t('fields.perUsd', { key: keyName(key, charging) })}
                    <FieldHelp title={t('fields.perUsd', { key: keyName(key, charging) })}>
                      <p>{t('help.perUsd')}</p>
                    </FieldHelp>
                  </Label>
                  <Input
                    id={id}
                    inputMode="decimal"
                    className="mt-1.5"
                    disabled={disabled}
                    {...register(`conversion.${key}`)}
                  />
                  <p className="text-muted-foreground mt-1 text-xs">{t('fields.beforeMarkup')}</p>
                  <FieldError message={errors.conversion?.[key]?.message} />
                  <Changed
                    change={changeAt(changes, 'conversion', key)}
                    baseNumber={baseNumber}
                    ctx={ctx}
                  />
                </div>
              );
            })}
            {shown.unitValue &&
              charging.currencies.map((currency) => {
                const id = `unitValue.${currency}`;
                return (
                  <div key={currency}>
                    <Label htmlFor={id} className="flex items-center gap-1.5">
                      {t('fields.unitValue', {
                        unit: charging.unit?.singular ?? '',
                        currency: currency.toUpperCase(),
                      })}
                      <FieldHelp title={t('fields.unitValueTitle')}>
                        <p>{t('help.unitValue')}</p>
                      </FieldHelp>
                    </Label>
                    <Input
                      id={id}
                      inputMode="decimal"
                      className="mt-1.5"
                      disabled={disabled}
                      {...register(`unitValue.${currency}`)}
                    />
                    <FieldError message={errors.unitValue?.[currency]?.message} />
                    <Changed
                      change={changeAt(changes, 'unitValue', currency)}
                      baseNumber={baseNumber}
                      ctx={ctx}
                    />
                  </div>
                );
              })}
          </div>
          {shown.unitValue && (
            <p className="text-muted-foreground text-sm">{t('editor.unitValueNote')}</p>
          )}
        </section>

        {/* 2. Tiers, and 3. the fee on an org's own keys. */}
        <section className="space-y-3" aria-labelledby="pb-tiers">
          <h2 id="pb-tiers" className="text-lg font-semibold">
            {t('sections.tiers')}
          </h2>
          <div className="bg-card overflow-x-auto rounded-lg border">
            <table className="w-full min-w-[640px] text-sm">
              <thead>
                <tr className="text-muted-foreground border-b text-left text-xs">
                  <th className="px-3 py-2 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      {t('fields.tierKey')}
                      <FieldHelp title={t('fields.tierKey')}>
                        <p>{t('help.tierKey')}</p>
                      </FieldHelp>
                    </span>
                  </th>
                  <th className="px-3 py-2 font-medium">{t('fields.tierName')}</th>
                  <th className="px-3 py-2 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      {t('fields.markup')}
                      <FieldHelp title={t('fields.markup')}>
                        <p>{t('help.markup')}</p>
                      </FieldHelp>
                    </span>
                  </th>
                  <th className="px-3 py-2 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      {t('fields.defaultTier')}
                      <FieldHelp title={t('fields.defaultTier')}>
                        <p>{t('help.defaultTier')}</p>
                      </FieldHelp>
                    </span>
                  </th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {tiers.fields.map((field, index) => (
                  <TierRow
                    key={field.id}
                    index={index}
                    control={control}
                    register={register}
                    errors={errors}
                    disabled={disabled}
                    changes={changes}
                    baseNumber={baseNumber}
                    ctx={ctx}
                    onRemove={() => tiers.remove(index)}
                    onDefault={(key) => setValue('defaultTier', key.trim(), { shouldDirty: true })}
                  />
                ))}
                {tiers.fields.length === 0 && (
                  <tr>
                    <td colSpan={5} className="text-muted-foreground px-3 py-3">
                      {t('editor.noTiers')}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <Changed change={changeAt(changes, 'defaultTier')} baseNumber={baseNumber} ctx={ctx} />
          <div className="flex flex-wrap items-center gap-4">
            <Button
              type="button"
              variant="outline"
              disabled={disabled}
              onClick={() => tiers.append({ key: '', label: '', markup: '' })}
            >
              {t('editor.addTier')}
            </Button>
            {shown.ownKeyFee && (
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <Label htmlFor="ownKeyFee" className="flex items-center gap-1.5">
                    {t('fields.ownKeyFee')}
                    <FieldHelp title={t('fields.ownKeyFee')}>
                      <p>{t('help.ownKeyFee')}</p>
                    </FieldHelp>
                  </Label>
                  <Input
                    id="ownKeyFee"
                    inputMode="decimal"
                    className="w-24"
                    aria-describedby="ownKeyFee-unit"
                    disabled={disabled}
                    {...register('ownKeyFee')}
                  />
                  <span id="ownKeyFee-unit" className="text-muted-foreground text-sm">
                    %
                  </span>
                </div>
                <FieldError message={errors.ownKeyFee?.message} />
                <Changed
                  change={changeAt(changes, 'ownKeyFee')}
                  baseNumber={baseNumber}
                  ctx={ctx}
                />
              </div>
            )}
          </div>
        </section>

        {/* 4. Token rates, per native token only. */}
        {shown.tokenRates && (
          <section className="space-y-3" aria-labelledby="pb-rates">
            <div>
              <h2 id="pb-rates" className="text-lg font-semibold">
                {t('sections.tokenRates')}
              </h2>
              <p className="text-muted-foreground text-sm">
                {t('editor.ratesIntro', {
                  unit: balanceKeys.map((k) => keyName(k, charging)).join(' / '),
                })}
              </p>
            </div>
            <div className="bg-card overflow-x-auto rounded-lg border">
              <table className="w-full min-w-[880px] text-sm">
                <thead>
                  <tr className="text-muted-foreground border-b text-left text-xs">
                    <th className="px-3 py-2 font-medium">{t('fields.model')}</th>
                    {balanceKeys.length > 1 && (
                      <th className="px-3 py-2 font-medium">{t('fields.billedIn')}</th>
                    )}
                    <th className="px-3 py-2 font-medium">
                      <span className="inline-flex items-center gap-1.5">
                        {t('rates.input')}
                        <FieldHelp title={t('rates.input')}>
                          <p>{t('help.rate')}</p>
                        </FieldHelp>
                      </span>
                    </th>
                    <th className="px-3 py-2 font-medium">{t('rates.output')}</th>
                    <th className="px-3 py-2 font-medium">
                      <span className="inline-flex items-center gap-1.5">
                        {t('rates.cacheRead')}
                        <FieldHelp title={t('rates.cacheRead')}>
                          <p>{t('help.cache')}</p>
                        </FieldHelp>
                      </span>
                    </th>
                    <th className="px-3 py-2 font-medium">{t('rates.cacheWrite')}</th>
                    <th className="px-3 py-2" />
                  </tr>
                </thead>
                <tbody>
                  {rates.fields.map((field, index) => {
                    const rowErrors = errors.tokenRates?.[index];
                    const rateCell = (part: 'input' | 'output' | 'cacheRead' | 'cacheWrite') => (
                      <td className="px-3 py-2 align-top">
                        <Input
                          aria-label={t(`rates.${part}`)}
                          inputMode="decimal"
                          placeholder={
                            part.startsWith('cache') ? t('editor.sameAsInput') : undefined
                          }
                          disabled={disabled}
                          {...register(`tokenRates.${index}.${part}`)}
                        />
                        <FieldError message={rowErrors?.[part]?.message} />
                        <Changed
                          change={changeAt(
                            changes,
                            'tokenRates',
                            watched.tokenRates?.[index]?.model ?? '',
                            `${field.balanceKey}.${part}`
                          )}
                          baseNumber={baseNumber}
                          ctx={ctx}
                        />
                      </td>
                    );
                    return (
                      <tr key={field.id} className="border-b last:border-0">
                        <td className="px-3 py-2 align-top">
                          <Input
                            aria-label={t('fields.model')}
                            disabled={disabled}
                            // The id must be exactly right, so it reads in full (t-1226).
                            className="font-mono text-xs"
                            style={{ minWidth: MODEL_FIELD_MIN_WIDTH }}
                            {...register(`tokenRates.${index}.model`)}
                          />
                          <FieldError message={rowErrors?.model?.message} />
                        </td>
                        {balanceKeys.length > 1 && (
                          <td className="px-3 py-2 align-top">
                            {keyName(field.balanceKey, charging)}
                          </td>
                        )}
                        {rateCell('input')}
                        {rateCell('output')}
                        {rateCell('cacheRead')}
                        {rateCell('cacheWrite')}
                        <td className="px-3 py-2 text-right align-top">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={disabled}
                            onClick={() => rates.remove(index)}
                          >
                            {t('editor.remove')}
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                  {rates.fields.length === 0 && (
                    <tr>
                      <td colSpan={7} className="text-muted-foreground px-3 py-3">
                        {t('editor.noRates')}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            <Button
              type="button"
              variant="outline"
              disabled={disabled}
              onClick={() =>
                rates.append(
                  balanceKeys.map((balanceKey) => ({
                    model: '',
                    balanceKey,
                    input: '',
                    output: '',
                    cacheRead: '',
                    cacheWrite: '',
                  }))
                )
              }
            >
              {t('editor.addModel')}
            </Button>
            <fieldset className="bg-card space-y-2 rounded-lg border p-4" disabled={disabled}>
              <legend className="flex items-center gap-1.5 px-1 text-sm font-medium">
                {t('fields.fallback')}
                <FieldHelp title={t('fields.fallback')}>
                  <p>{t('help.fallback')}</p>
                </FieldHelp>
              </legend>
              <label className="flex items-center gap-2 text-sm">
                <input type="radio" value="refuse" {...register('fallback')} />
                {t('editor.fallbackRefuse')}
              </label>
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <label className="flex items-center gap-2">
                  <input type="radio" value="charge" {...register('fallback')} />
                  {t('editor.fallbackCharge')}
                </label>
                <Input
                  aria-label={t('fields.fallbackMarkup')}
                  inputMode="decimal"
                  className="w-24"
                  {...register('fallbackMarkup')}
                />
                <span className="text-muted-foreground">%</span>
              </div>
              <FieldError message={errors.fallbackMarkup?.message} />
              <Changed change={changeAt(changes, 'fallback')} baseNumber={baseNumber} ctx={ctx} />
              {modelsWithoutRate !== null && (
                <p className="text-muted-foreground text-xs" data-testid="models-without-rate">
                  {modelsWithoutRate.length === 0
                    ? t('editor.allModelsRated')
                    : t('editor.modelsWithoutRate', {
                        count: modelsWithoutRate.length,
                        models: modelsWithoutRate.join(', '),
                      })}
                </p>
              )}
            </fieldset>
          </section>
        )}

        {/* 5. Packs, prepaid only. */}
        {shown.packs && (
          <section className="space-y-3" aria-labelledby="pb-packs">
            <h2 id="pb-packs" className="text-lg font-semibold">
              {t('sections.packs')}
            </h2>
            {packs.fields.map((field, index) => (
              <PackCard
                key={field.id}
                index={index}
                control={control}
                register={register}
                errors={errors}
                disabled={disabled}
                open={openPacks.has(index)}
                onToggle={() =>
                  setOpenPacks((open) => {
                    const next = new Set(open);
                    if (next.has(index)) next.delete(index);
                    else next.add(index);
                    return next;
                  })
                }
                onRemove={() => {
                  packs.remove(index);
                  setOpenPacks(new Set());
                }}
                charging={charging}
                changes={changes}
                baseNumber={baseNumber}
                ctx={ctx}
                t={t}
              />
            ))}
            {packs.fields.length === 0 && (
              <p className="text-muted-foreground text-sm">{t('editor.noPacks')}</p>
            )}
            <Button
              type="button"
              variant="outline"
              disabled={disabled}
              onClick={() => {
                setOpenPacks((open) => new Set([...open, packs.fields.length]));
                packs.append(emptyPack(charging));
              }}
            >
              {t('editor.addPack')}
            </Button>
          </section>
        )}

        {/* 6. Plan allowances, prepaid only. */}
        {shown.planAllowances && (
          <section className="space-y-3" aria-labelledby="pb-plans">
            <div>
              <h2 id="pb-plans" className="text-lg font-semibold">
                {t('sections.planAllowances')}
              </h2>
              <p className="text-muted-foreground text-sm">{t('editor.allowancesIntro')}</p>
            </div>
            <div className="bg-card overflow-x-auto rounded-lg border">
              <table className="w-full min-w-[420px] text-sm">
                <thead>
                  <tr className="text-muted-foreground border-b text-left text-xs">
                    <th className="px-3 py-2 font-medium">{t('fields.plan')}</th>
                    {balanceKeys.map((key) => (
                      <th key={key} className="px-3 py-2 font-medium">
                        <span className="inline-flex items-center gap-1.5">
                          {t('fields.eachPeriod', { key: keyName(key, charging) })}
                          <FieldHelp
                            title={t('fields.eachPeriod', { key: keyName(key, charging) })}
                          >
                            <p>{t('help.allowance')}</p>
                          </FieldHelp>
                        </span>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {allowancePlanKeys(content, charging).map((plan) => {
                    const label = charging.plans.find((p) => p.key === plan)?.label;
                    return (
                      <tr key={plan} className="border-b last:border-0">
                        <td className="px-3 py-2 align-top">
                          {label ?? (
                            <span>
                              <span className="font-mono">{plan}</span>{' '}
                              <span className="text-destructive text-xs">
                                {t('editor.noSuchPlan')}
                              </span>
                            </span>
                          )}
                        </td>
                        {balanceKeys.map((key) => (
                          <td key={key} className="px-3 py-2 align-top">
                            <Input
                              aria-label={t('fields.allowanceFor', {
                                plan: label ?? plan,
                                key: keyName(key, charging),
                              })}
                              inputMode="decimal"
                              className="max-w-[200px]"
                              disabled={disabled}
                              {...register(`planAllowances.${plan}.${key}`)}
                            />
                            <FieldError message={errors.planAllowances?.[plan]?.[key]?.message} />
                            <Changed
                              change={
                                changeAt(changes, 'planAllowances', plan, key) ??
                                changeAt(changes, 'planAllowances', plan)
                              }
                              baseNumber={baseNumber}
                              ctx={ctx}
                            />
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {problems.length > 0 && (
          <section
            className="border-destructive/50 bg-destructive/5 space-y-1 rounded-lg border p-4"
            aria-labelledby="pb-problems"
            data-testid="publish-problems"
          >
            <h2 id="pb-problems" className="text-destructive text-sm font-semibold">
              {t('editor.problemsTitle')}
            </h2>
            <ul className="list-disc space-y-0.5 pl-5 text-sm">
              {problems.map((problem) => (
                <li key={`${problem.path}:${problem.message}`}>
                  {describePath(problem.path)}: {problem.message}
                </li>
              ))}
            </ul>
            <p className="text-muted-foreground text-xs">{t('editor.problemsNote')}</p>
          </section>
        )}

        {mayChange && (
          <div className="space-y-2">
            {buttons('bottom')}
            <SaveError failure={save.failure} onRevealField={revealFields} />
          </div>
        )}
      </form>

      {publishing && (
        <PublishDialog
          draftId={draftId}
          open={publishing}
          onOpenChange={setPublishing}
          nextNumber={(base?.number ?? 0) + 1}
          base={base ? { number: base.number, effectiveFrom: base.effectiveFrom } : null}
          changes={
            base?.content
              ? diffPriceBooks(base.content, saved).map((c) => describeChange(c, ctx))
              : null
          }
          describePath={describePath}
        />
      )}
    </>
  );
}

type RegisterFn = ReturnType<typeof useForm<EditorValues>>['register'];
type ErrorsOf = ReturnType<typeof useForm<EditorValues>>['formState']['errors'];
type Ctx = Parameters<typeof formatChangeValue>[2];

function TierRow({
  index,
  control,
  register,
  errors,
  disabled,
  changes,
  baseNumber,
  ctx,
  onRemove,
  onDefault,
}: {
  index: number;
  control: Control<EditorValues>;
  register: RegisterFn;
  errors: ErrorsOf;
  disabled: boolean;
  changes: readonly PriceBookChange[];
  baseNumber: number | null;
  ctx: Ctx;
  onRemove: () => void;
  onDefault: (key: string) => void;
}) {
  const { t } = ctx;
  const key = useWatch({ control, name: `tiers.${index}.key` });
  const defaultTier = useWatch({ control, name: 'defaultTier' });
  const rowErrors = errors.tiers?.[index];
  const added = changeAt(changes, 'tiers', key);
  return (
    <tr className="border-b last:border-0">
      <td className="px-3 py-2 align-top">
        <Input
          aria-label={t('fields.tierKey')}
          disabled={disabled}
          {...register(`tiers.${index}.key`)}
        />
        <FieldError message={rowErrors?.key?.message} />
        {added?.kind === 'added' && baseNumber !== null && (
          <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
            {t('editor.newInDraft')}
          </p>
        )}
      </td>
      <td className="px-3 py-2 align-top">
        <Input
          aria-label={t('fields.tierName')}
          disabled={disabled}
          {...register(`tiers.${index}.label`)}
        />
        <FieldError message={rowErrors?.label?.message} />
        <Changed
          change={changeAt(changes, 'tiers', key, 'label')}
          baseNumber={baseNumber}
          ctx={ctx}
        />
      </td>
      <td className="px-3 py-2 align-top">
        <div className="flex items-center gap-1">
          <Input
            aria-label={t('fields.markup')}
            inputMode="decimal"
            disabled={disabled}
            {...register(`tiers.${index}.markup`)}
          />
          <span className="text-muted-foreground">%</span>
        </div>
        <FieldError message={rowErrors?.markup?.message} />
        <Changed
          change={changeAt(changes, 'tiers', key, 'markupBps')}
          baseNumber={baseNumber}
          ctx={ctx}
        />
      </td>
      <td className="px-3 py-2 align-top">
        <input
          type="radio"
          name="defaultTierChoice"
          aria-label={t('fields.defaultTier')}
          disabled={disabled || key.trim() === ''}
          checked={key.trim() !== '' && key.trim() === defaultTier.trim()}
          onChange={() => onDefault(key)}
        />
      </td>
      <td className="px-3 py-2 text-right align-top">
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={onRemove}>
          {t('editor.remove')}
        </Button>
      </td>
    </tr>
  );
}

function PackCard({
  index,
  control,
  register,
  errors,
  disabled,
  open,
  onToggle,
  onRemove,
  charging,
  changes,
  baseNumber,
  ctx,
  t,
}: {
  index: number;
  control: Control<EditorValues>;
  register: RegisterFn;
  errors: ErrorsOf;
  disabled: boolean;
  open: boolean;
  onToggle: () => void;
  onRemove: () => void;
  charging: StaffChargingView;
  changes: readonly PriceBookChange[];
  baseNumber: number | null;
  ctx: Ctx;
  t: PriceBookT;
}) {
  const pack = useWatch({ control, name: `packs.${index}` });
  const packErrors = errors.packs?.[index];
  const packKey = pack.key;
  const isNew = changeAt(changes, 'packs', packKey)?.kind === 'added' && baseNumber !== null;
  const unitKey = charging.way === 'prepaid_unit' ? 'unit' : null;
  const prices = pack.prices
    .filter((price) => price.price.trim() !== '')
    .map((price) => `${price.price} ${price.currency.toUpperCase()}`)
    .join(t('editor.or'));
  const firstAmount = pack.prices.find((price) => price.amount.trim() !== '');
  const amount = firstAmount
    ? `${firstAmount.amount} ${keyName(unitKey ?? firstAmount.currency, charging)}`
    : '';
  const fieldChanged = (field: string) => changeAt(changes, 'packs', packKey, field);
  const hasChanges = changes.some(
    (change) => change.section === 'packs' && change.item === packKey
  );

  return (
    <div
      className={`bg-card space-y-4 rounded-lg border p-4 ${isNew || hasChanges ? 'border-amber-500/60' : ''}`}
      data-testid={`pack-${index}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm">
          <span className="font-semibold">{pack.label || pack.key || t('editor.newPack')}</span>
          {amount && `, ${amount}`}
          {prices && `, ${prices}`}
          {', '}
          {pack.expiresAfterDays.trim() === ''
            ? t('editor.neverExpire')
            : t('editor.expireAfter', { days: pack.expiresAfterDays })}
          {isNew && (
            <span className="ml-2 text-xs text-amber-700 dark:text-amber-400">
              {t('editor.newInDraft')}
            </span>
          )}
        </p>
        <Button type="button" variant="outline" size="sm" onClick={onToggle} aria-expanded={open}>
          {open ? t('editor.close') : t('editor.edit')}
        </Button>
      </div>
      {open && (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <Label htmlFor={`packs.${index}.key`} className="flex items-center gap-1.5">
                {t('packFields.key')}
                <FieldHelp title={t('packFields.key')}>
                  <p>{t('help.packKey')}</p>
                </FieldHelp>
              </Label>
              <Input
                id={`packs.${index}.key`}
                className="mt-1.5"
                disabled={disabled}
                {...register(`packs.${index}.key`)}
              />
              <FieldError message={packErrors?.key?.message} />
            </div>
            <div>
              <Label htmlFor={`packs.${index}.label`}>{t('packFields.label')}</Label>
              <Input
                id={`packs.${index}.label`}
                className="mt-1.5"
                disabled={disabled}
                {...register(`packs.${index}.label`)}
              />
              <FieldError message={packErrors?.label?.message} />
              <Changed change={fieldChanged('label')} baseNumber={baseNumber} ctx={ctx} />
            </div>
            <div>
              <Label
                htmlFor={`packs.${index}.priceLookupKey`}
                className="flex items-center gap-1.5"
              >
                {t('packFields.priceLookupKey')}
                <FieldHelp title={t('packFields.priceLookupKey')}>
                  <p>{t('help.lookupKey')}</p>
                </FieldHelp>
              </Label>
              <Input
                id={`packs.${index}.priceLookupKey`}
                className="mt-1.5"
                disabled={disabled}
                {...register(`packs.${index}.priceLookupKey`)}
              />
              <p className="text-muted-foreground mt-1 text-xs">{t('editor.newEveryVersion')}</p>
              <FieldError message={packErrors?.priceLookupKey?.message} />
              <Changed change={fieldChanged('priceLookupKey')} baseNumber={baseNumber} ctx={ctx} />
            </div>
            <div>
              <Label
                htmlFor={`packs.${index}.expiresAfterDays`}
                className="flex items-center gap-1.5"
              >
                {t('packFields.expiresAfterDays')}
                <FieldHelp title={t('packFields.expiresAfterDays')}>
                  <p>{t('help.expiry')}</p>
                </FieldHelp>
              </Label>
              <Input
                id={`packs.${index}.expiresAfterDays`}
                inputMode="numeric"
                placeholder={t('editor.never')}
                className="mt-1.5"
                disabled={disabled}
                {...register(`packs.${index}.expiresAfterDays`)}
              />
              <FieldError message={packErrors?.expiresAfterDays?.message} />
              <Changed
                change={fieldChanged('expiresAfterDays')}
                baseNumber={baseNumber}
                ctx={ctx}
              />
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] text-sm">
              <thead>
                <tr className="text-muted-foreground border-b text-left text-xs">
                  <th className="px-2 py-2 font-medium">{t('fields.billedIn')}</th>
                  <th className="px-2 py-2 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      {unitKey
                        ? t('fields.packAdds', { key: keyName(unitKey, charging) })
                        : t('fields.packAddsMoney')}
                      <FieldHelp title={t('fields.packAddsMoney')}>
                        <p>{t('help.packAmount')}</p>
                      </FieldHelp>
                    </span>
                  </th>
                  <th className="px-2 py-2 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      {t('packFields.priceMinor')}
                      <FieldHelp title={t('packFields.priceMinor')}>
                        <p>{t('help.packPrice')}</p>
                      </FieldHelp>
                    </span>
                  </th>
                  <th className="px-2 py-2 font-medium">{t('packFields.taxInclusive')}</th>
                  <th className="px-2 py-2 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      {t('packFields.taxAt')}
                      <FieldHelp title={t('packFields.taxAt')}>
                        <p>{t('help.taxAt')}</p>
                      </FieldHelp>
                    </span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {pack.prices.map((price, p) => {
                  const priceErrors = packErrors?.prices?.[p];
                  const at = (part: string) => fieldChanged(`prices.${price.currency}.${part}`);
                  return (
                    <tr key={price.currency} className="border-b last:border-0">
                      <td className="px-2 py-2 align-top">
                        {price.currency.toUpperCase()}
                        {!charging.currencies.includes(price.currency) && (
                          <span className="text-destructive block text-xs">
                            {t('editor.notBilledIn')}
                          </span>
                        )}
                      </td>
                      <td className="px-2 py-2 align-top">
                        <Input
                          aria-label={t('fields.packAddsIn', {
                            currency: price.currency.toUpperCase(),
                          })}
                          inputMode="decimal"
                          disabled={disabled}
                          {...register(`packs.${index}.prices.${p}.amount`)}
                        />
                        <FieldError message={priceErrors?.amount?.message} />
                        <Changed change={at('micros')} baseNumber={baseNumber} ctx={ctx} />
                      </td>
                      <td className="px-2 py-2 align-top">
                        <Input
                          aria-label={t('fields.priceIn', {
                            currency: price.currency.toUpperCase(),
                          })}
                          inputMode="decimal"
                          disabled={disabled}
                          {...register(`packs.${index}.prices.${p}.price`)}
                        />
                        <FieldError message={priceErrors?.price?.message} />
                        <Changed change={at('priceMinor')} baseNumber={baseNumber} ctx={ctx} />
                      </td>
                      <td className="px-2 py-2 align-top">
                        <input
                          type="checkbox"
                          aria-label={t('fields.taxInclusiveIn', {
                            currency: price.currency.toUpperCase(),
                          })}
                          disabled={disabled}
                          {...register(`packs.${index}.prices.${p}.taxInclusive`)}
                        />
                        <Changed change={at('taxInclusive')} baseNumber={baseNumber} ctx={ctx} />
                      </td>
                      <td className="px-2 py-2 align-top">
                        <select
                          aria-label={t('fields.taxAtIn', {
                            currency: price.currency.toUpperCase(),
                          })}
                          className="border-input bg-background h-9 rounded-md border px-2 text-sm"
                          disabled={disabled}
                          {...register(`packs.${index}.prices.${p}.taxAt`)}
                        >
                          <option value="purchase">{t('values.taxAtPurchase')}</option>
                          <option value="spend">{t('values.taxAtSpend')}</option>
                        </select>
                        <Changed change={at('taxAt')} baseNumber={baseNumber} ctx={ctx} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={onRemove}>
            {t('editor.removePack')}
          </Button>
        </>
      )}
    </div>
  );
}
