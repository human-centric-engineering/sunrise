'use client';

/**
 * PublishDialog — publishing the draft (§144 t-1223, design C3).
 *
 * Over `POST /api/v1/admin/billing/price-book/[id]/publish`. Says that
 * publishing cannot be undone, lists what changes from the version before,
 * and takes when it applies (now, or a later moment in UTC) and a note staff
 * see beside it. The publish button stays off until the tick box is ticked.
 * A refusal shows beside the button, each field it names said in words; on
 * success the page moves to the published version.
 */

import { useRouter } from 'next/navigation';
import { useId, useState } from 'react';
import { useTranslations } from 'next-intl';

import {
  namedRefusal,
  priceBookVersionHref,
} from '@/components/admin/billing/price-book/price-book-view';
import { SaveError } from '@/components/forms/form-error';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { FieldHelp } from '@/components/ui/field-help';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { useCommittedDialog } from '@/lib/hooks/use-committed-dialog';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';

export interface PublishDialogProps {
  draftId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The number the draft becomes. */
  nextNumber: number;
  /** The latest published version, which this one must start after; null when none is. */
  base: { number: number; effectiveFrom: string } | null;
  /**
   * What changes from the version before, each in a line; null when there is
   * none before, or its content could not be read.
   */
  changes: readonly string[] | null;
  /** A server path in words, for naming a refused field. */
  describePath: (path: string) => string;
}

/** The most a note may be: the publish route's limit. */
export const NOTE_MAX = 2000;

/** A `datetime-local` value (`2027-02-01T00:00`) read as UTC, or null when it is not one. */
export function utcFromLocalInput(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const date = new Date(`${value}:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatUtc(iso: string): string {
  return new Date(iso).toLocaleString('en-GB', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function PublishDialog({
  draftId,
  open,
  onOpenChange,
  nextNumber,
  base,
  changes,
  describePath,
}: PublishDialogProps) {
  const t = useTranslations('englishOnly.staff.priceBook');
  const router = useRouter();
  const ids = useId();
  const [when, setWhen] = useState<'now' | 'later'>('now');
  const [at, setAt] = useState('');
  const [note, setNote] = useState('');
  const [checked, setChecked] = useState(false);
  const [pending, setPending] = useState(false);
  const save = useSaveFailure({ fallback: t('publish.failed'), fields: NO_SERVER_FIELDS });

  const dialog = useCommittedDialog({
    open,
    pending,
    onClose: () => onOpenChange(false),
    clear: save.clear,
  });

  const publish = async () => {
    const problems: Array<{ field: string; message: string }> = [];
    const effectiveFrom = when === 'later' ? utcFromLocalInput(at) : null;
    if (when === 'later' && effectiveFrom === null) {
      problems.push({ field: `${ids}-at`, message: t('publish.needsDate') });
    }
    if (note.trim() === '')
      problems.push({ field: `${ids}-note`, message: t('publish.needsNote') });
    if (save.block(problems)) return;

    setPending(true);
    try {
      const version = await apiClient.post<{ id: string }>(API.ADMIN.priceBookPublish(draftId), {
        body: {
          note: note.trim(),
          ...(effectiveFrom ? { effectiveFrom: effectiveFrom.toISOString() } : {}),
        },
      });
      onOpenChange(false);
      router.push(priceBookVersionHref(version.id));
      router.refresh();
    } catch (err) {
      save.report(namedRefusal(err, describePath));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={dialog.onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t('publish.title', { number: nextNumber })}</DialogTitle>
          <DialogDescription className="sr-only">{t('publish.cannotUndo')}</DialogDescription>
        </DialogHeader>

        <div
          className="border-destructive/50 bg-destructive/5 rounded-md border p-3 text-sm"
          role="note"
        >
          <p className="text-destructive font-semibold">{t('publish.cannotUndo')}</p>
          <p>{t('publish.cannotUndoBody')}</p>
        </div>

        <div className="space-y-1 text-sm">
          <p className="font-medium">
            {base ? t('publish.changesFrom', { number: base.number }) : t('publish.firstVersion')}
          </p>
          {base && changes === null && (
            <p className="text-muted-foreground">{t('publish.changesUnknown')}</p>
          )}
          {changes !== null &&
            (changes.length === 0 ? (
              <p className="text-muted-foreground">{t('publish.noChanges')}</p>
            ) : (
              <ul className="list-disc space-y-0.5 pl-5" data-testid="publish-changes">
                {changes.map((change) => (
                  <li key={change}>{change}</li>
                ))}
              </ul>
            ))}
        </div>

        <fieldset className="space-y-2 text-sm" disabled={pending}>
          <legend className="flex items-center gap-1.5 font-medium">
            {t('publish.takesEffect')}
            <FieldHelp title={t('publish.takesEffect')}>
              <p>{t('help.takesEffect')}</p>
            </FieldHelp>
          </legend>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name={`${ids}-when`}
              checked={when === 'now'}
              onChange={() => setWhen('now')}
            />
            {t('publish.now')}
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name={`${ids}-when`}
                checked={when === 'later'}
                onChange={() => setWhen('later')}
              />
              {t('publish.later')}
            </label>
            <Input
              id={`${ids}-at`}
              name={`${ids}-at`}
              type="datetime-local"
              aria-label={t('publish.laterAt')}
              className="w-auto"
              value={at}
              disabled={when !== 'later'}
              onChange={(e) => setAt(e.target.value)}
            />
            <span className="text-muted-foreground">UTC</span>
          </div>
          <p className="text-muted-foreground text-xs">
            {base
              ? t('publish.afterBase', { number: base.number, date: formatUtc(base.effectiveFrom) })
              : t('publish.noneBefore')}
          </p>
        </fieldset>

        <div className="space-y-1.5 text-sm">
          <Label htmlFor={`${ids}-note`} className="flex items-center gap-1.5">
            {t('publish.note')}
            <FieldHelp title={t('publish.note')}>
              <p>{t('help.note')}</p>
            </FieldHelp>
          </Label>
          <Textarea
            id={`${ids}-note`}
            name={`${ids}-note`}
            value={note}
            maxLength={NOTE_MAX}
            disabled={pending}
            onChange={(e) => setNote(e.target.value)}
          />
          <p className="text-muted-foreground text-xs">{t('publish.noteSeenBy')}</p>
        </div>

        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-1"
            checked={checked}
            disabled={pending}
            onChange={(e) => setChecked(e.target.checked)}
          />
          <span>{t('publish.confirm')}</span>
        </label>

        <DialogFooter className="flex-col gap-2 sm:flex-col sm:items-stretch">
          <SaveError failure={save.failure} />
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="destructive"
              {...dialog.actionProps({ disabled: !checked })}
              onClick={() => void publish()}
            >
              {pending ? t('publish.publishing') : t('publish.button', { number: nextNumber })}
            </Button>
            <Button
              type="button"
              variant="outline"
              {...dialog.cancelProps}
              onClick={() => onOpenChange(false)}
            >
              {t('publish.back')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
