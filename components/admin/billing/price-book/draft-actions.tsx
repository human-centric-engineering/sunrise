'use client';

/**
 * Starting and deleting the price list draft (§144 t-1223, design C1).
 *
 * `StartDraftButton` posts `POST /api/v1/admin/billing/price-book`, which
 * copies the latest version (or starts an empty list), and opens the editor.
 * It is off, saying why, while a draft exists. `DeleteDraftButton` asks first,
 * then `DELETE …/price-book/[id]`. A refusal shows beside the button.
 */

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useTranslations } from 'next-intl';

import { priceBookVersionHref } from '@/components/admin/billing/price-book/price-book-view';
import { SaveError } from '@/components/forms/form-error';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { useCommittedDialog } from '@/lib/hooks/use-committed-dialog';
import { useSaveFailure } from '@/lib/hooks/use-save-failure';

export function StartDraftButton({
  draftExists,
  mayChange,
  variant = 'default',
}: {
  draftExists: boolean;
  mayChange: boolean;
  variant?: 'default' | 'outline';
}) {
  const t = useTranslations('englishOnly.staff.priceBook');
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const save = useSaveFailure({ fallback: t('versions.startFailed') });

  const start = async () => {
    save.clear();
    setPending(true);
    try {
      const draft = await apiClient.post<{ id: string }>(API.ADMIN.PRICE_BOOK);
      router.push(priceBookVersionHref(draft.id));
    } catch (err) {
      save.report(err);
      setPending(false);
    }
  };

  return (
    <div className="flex flex-col items-start gap-1 sm:items-end">
      <Button
        type="button"
        variant={variant}
        disabled={draftExists || !mayChange || pending}
        onClick={() => void start()}
      >
        {pending ? t('versions.starting') : t('versions.startDraft')}
      </Button>
      {draftExists && <p className="text-muted-foreground text-xs">{t('versions.oneDraft')}</p>}
      <SaveError failure={save.failure} />
    </div>
  );
}

export function DeleteDraftButton({ draftId, mayChange }: { draftId: string; mayChange: boolean }) {
  const t = useTranslations('englishOnly.staff.priceBook');
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const save = useSaveFailure({ fallback: t('versions.deleteFailed') });
  const dialog = useCommittedDialog({
    open,
    pending,
    onClose: () => setOpen(false),
    clear: save.clear,
  });

  const remove = async () => {
    setPending(true);
    try {
      await apiClient.delete(API.ADMIN.priceBookVersion(draftId));
      setOpen(false);
      router.refresh();
    } catch (err) {
      save.report(err);
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <Button type="button" variant="outline" disabled={!mayChange} onClick={() => setOpen(true)}>
        {t('versions.deleteDraft')}
      </Button>
      <AlertDialog open={open} onOpenChange={dialog.onOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('versions.deleteTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('versions.deleteBody')}</AlertDialogDescription>
          </AlertDialogHeader>
          <SaveError failure={save.failure} />
          <AlertDialogFooter>
            <AlertDialogCancel {...dialog.cancelProps}>{t('versions.keepDraft')}</AlertDialogCancel>
            <AlertDialogAction
              {...dialog.actionProps()}
              onClick={(e) => dialog.confirm(e, () => void remove())}
            >
              {t('versions.deleteDraft')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
