'use client';

/**
 * The one question the embedding switch card asks before Cancel or Switch now
 * (§132 t-1254). The dialog stays open while the request runs, so a refusal
 * (409, 422, whatever its code) shows inside it through `<SaveError>`, beside
 * the button that was pressed (`.context/ui/form-errors.md`).
 */

import * as React from 'react';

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
import { useCommittedDialog } from '@/lib/hooks/use-committed-dialog';
import type { SaveFailure } from '@/lib/errors/save-error';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pending: boolean;
  title: string;
  body: React.ReactNode;
  keepLabel: string;
  actionLabel: string;
  pendingLabel: string;
  failure: SaveFailure<string> | null;
  clearFailure: () => void;
  onConfirm: () => Promise<void>;
  destructive?: boolean;
}

export function ConfirmAction({
  open,
  onOpenChange,
  pending,
  title,
  body,
  keepLabel,
  actionLabel,
  pendingLabel,
  failure,
  clearFailure,
  onConfirm,
  destructive = false,
}: Props): React.ReactElement {
  const dialog = useCommittedDialog({
    open,
    pending,
    onClose: () => onOpenChange(false),
    clear: clearFailure,
  });

  return (
    <AlertDialog open={open} onOpenChange={dialog.onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2">{body}</div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <SaveError failure={failure} />
        <AlertDialogFooter>
          <AlertDialogCancel {...dialog.cancelProps}>{keepLabel}</AlertDialogCancel>
          <AlertDialogAction
            {...dialog.actionProps()}
            className={
              destructive
                ? 'bg-destructive text-destructive-foreground hover:bg-destructive/90'
                : ''
            }
            onClick={(e) => dialog.confirm(e, onConfirm)}
          >
            {pending ? pendingLabel : actionLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
