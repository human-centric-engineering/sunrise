'use client';

/**
 * Feature Flag List Component (Phase 4.4)
 *
 * Displays feature flags with quick toggle functionality.
 */

import { useState, useCallback, useEffect } from 'react';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Button } from '@/components/ui/button';
import { useSharedSettingsReadOnly } from '@/components/admin/shared-settings-access';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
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
import { Flag, Plus, Trash2 } from 'lucide-react';
import { TableCard } from '@/components/admin/page-parts/table-card';
import type { FeatureFlag } from '@/types/prisma';
import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { ClientDate } from '@/components/ui/client-date';
import { SaveError } from '@/components/forms/form-error';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';
import { useCommittedDialog } from '@/lib/hooks/use-committed-dialog';

interface FeatureFlagListProps {
  initialFlags: FeatureFlag[];
  onCreateClick: () => void;
  onEditClick: (flag: FeatureFlag) => void;
}

export function FeatureFlagList({
  initialFlags,
  onCreateClick,
  onEditClick,
}: FeatureFlagListProps) {
  const readOnly = useSharedSettingsReadOnly();
  // The action column is dropped when read-only; spanning rows follow it.
  const columnCount = 4 + (readOnly ? 0 : 1);
  const [flags, setFlags] = useState(initialFlags);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  // One failure box above the table for row toggles; the delete dialog has its own.
  const listSave = useSaveFailure({
    fallback: 'Could not update the flag. Try again.',
    fields: NO_SERVER_FIELDS,
  });
  const deleteSave = useSaveFailure({
    fallback: 'Could not delete the flag. Try again.',
    fields: NO_SERVER_FIELDS,
  });
  const { clear: clearList, report: reportList } = listSave;
  const { clear: clearDelete, report: reportDelete } = deleteSave;

  // Sync with parent state when initialFlags changes (e.g., after creating a new flag)
  useEffect(() => {
    setFlags(initialFlags);
  }, [initialFlags]);

  /**
   * Toggle a flag's enabled state
   */
  const handleToggle = useCallback(
    async (flag: FeatureFlag) => {
      setTogglingId(flag.id);
      clearList();

      try {
        const updatedFlag = await apiClient.patch<FeatureFlag>(API.ADMIN.featureFlag(flag.id), {
          body: { enabled: !flag.enabled },
        });

        setFlags((prev) => prev.map((f) => (f.id === flag.id ? updatedFlag : f)));
      } catch (err) {
        reportList(err, `Couldn't update "${flag.name}"`);
      } finally {
        setTogglingId(null);
      }
    },
    [clearList, reportList]
  );

  /**
   * Delete a flag
   */
  const handleDelete = useCallback(async () => {
    if (!deleteId) return;

    setIsDeleting(true);
    clearDelete();

    try {
      await apiClient.delete(API.ADMIN.featureFlag(deleteId));
      setFlags((prev) => prev.filter((f) => f.id !== deleteId));
      setDeleteId(null);
    } catch (err) {
      // The dialog stays open with the failure above its buttons.
      reportDelete(err);
    } finally {
      setIsDeleting(false);
    }
  }, [deleteId, clearDelete, reportDelete]);

  // Committed while the delete runs; a failure from one row never shows on the next.
  const deleteDialog = useCommittedDialog({
    open: !!deleteId,
    pending: isDeleting,
    onClose: () => setDeleteId(null),
    clear: clearDelete,
  });

  return (
    <div className="space-y-4">
      <SaveError failure={listSave.failure} />

      <TableCard
        label="Feature flags"
        title="Flags"
        action={
          readOnly ? undefined : (
            <Button onClick={onCreateClick}>
              <Plus className="mr-2 h-4 w-4" />
              Create Flag
            </Button>
          )
        }
        footer={
          <span>
            {flags.length} feature flag{flags.length !== 1 ? 's' : ''}
          </span>
        }
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead className="hidden md:table-cell">Description</TableHead>
              <TableHead className="text-center">Enabled</TableHead>
              <TableHead className="hidden sm:table-cell">Created</TableHead>
              {!readOnly && <TableHead className="w-12">Actions</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {flags.length === 0 ? (
              <TableRow>
                <TableCell colSpan={columnCount} className="h-24 text-center">
                  <div className="flex flex-col items-center gap-2">
                    <Flag className="text-muted-foreground h-8 w-8" aria-hidden />
                    <p className="text-muted-foreground">No feature flags yet</p>
                    {!readOnly && (
                      <Button variant="outline" size="sm" onClick={onCreateClick}>
                        Create your first flag
                      </Button>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ) : (
              flags.map((flag) => (
                <TableRow key={flag.id}>
                  <TableCell>
                    <div className="flex flex-col gap-1">
                      <button
                        type="button"
                        onClick={() => onEditClick(flag)}
                        className="w-fit text-left"
                      >
                        <Badge
                          variant="outline"
                          className="hover:bg-accent cursor-pointer font-mono text-xs transition-colors"
                        >
                          {flag.name}
                        </Badge>
                      </button>
                      {flag.description && (
                        <p className="text-muted-foreground line-clamp-1 text-xs md:hidden">
                          {flag.description}
                        </p>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="hidden md:table-cell">
                    <p className="text-muted-foreground line-clamp-2 text-sm">
                      {flag.description || '-'}
                    </p>
                  </TableCell>
                  <TableCell className="text-center">
                    <Switch
                      checked={flag.enabled}
                      onCheckedChange={() => void handleToggle(flag)}
                      disabled={readOnly || togglingId === flag.id}
                      aria-label={`Toggle ${flag.name}`}
                    />
                  </TableCell>
                  <TableCell className="text-muted-foreground hidden sm:table-cell">
                    <ClientDate date={flag.createdAt} />
                  </TableCell>
                  {!readOnly && (
                    <TableCell>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="text-tone-danger-foreground hover:bg-tone-danger hover:text-tone-danger-foreground"
                        onClick={() => setDeleteId(flag.id)}
                      >
                        <Trash2 className="h-4 w-4" />
                        <span className="sr-only">Delete {flag.name}</span>
                      </Button>
                    </TableCell>
                  )}
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </TableCard>

      {/* Delete Confirmation Dialog */}
      <AlertDialog open={!!deleteId} onOpenChange={deleteDialog.onOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Feature Flag</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete this feature flag? This action cannot be undone. Any
              code checking this flag will receive a &quot;false&quot; value.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <SaveError failure={deleteSave.failure} />
          <AlertDialogFooter>
            <AlertDialogCancel {...deleteDialog.cancelProps}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              {...deleteDialog.actionProps()}
              onClick={(e) => deleteDialog.confirm(e, handleDelete)}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {isDeleting ? 'Deleting...' : 'Delete'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
