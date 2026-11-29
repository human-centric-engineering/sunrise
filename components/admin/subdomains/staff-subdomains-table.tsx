'use client';

/**
 * Org subdomains as platform staff act on them (§140 t-1137): the review
 * queue on `/admin/subdomains`, and one org's names on `/admin/orgs/[id]`.
 *
 * A name awaiting review is approved (`POST …/approve`) or refused with a
 * reason (`POST …/refuse`, which frees it; the reason goes on the audit
 * entry). A live name is revoked (`POST …/revoke`): it is held for 90 days
 * and the org cannot take it back, and when it was the org's primary, its
 * oldest other live name becomes primary and the owners are emailed. The
 * routes decide, including that these changes are made from the install
 * organisation only; their refusal is shown as worded. Staff-only, so the
 * copy is English, as the other staff pages' is.
 */

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { FieldHelp } from '@/components/ui/field-help';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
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
import { SaveError } from '@/components/forms/form-error';
import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { useCommittedDialog } from '@/lib/hooks/use-committed-dialog';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';

/** One name as `GET /api/v1/admin/subdomains` returns it. */
export interface StaffSubdomainRow {
  id: string;
  name: string;
  status: 'LIVE' | 'HELD_FOR_REVIEW';
  primary: boolean;
  liveAt: string | null;
  createdAt: string;
  claimedBy: { id: string; name: string | null } | null;
  org: { id: string; name: string; slug: string };
}

export interface StaffSubdomainsTableProps {
  rows: StaffSubdomainRow[];
  /** Show each row's org: the queue spans every org, an org's page does not. */
  showOrg: boolean;
  /** What the table says with no rows. */
  empty: string;
}

/** The longest refusal reason the route accepts. */
const REASON_MAX = 500;

type Dialog = { kind: 'refuse' | 'revoke'; row: StaffSubdomainRow } | null;

function dateOf(iso: string): string {
  return new Date(iso).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

export function StaffSubdomainsTable({ rows, showOrg, empty }: StaffSubdomainsTableProps) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [reason, setReason] = useState('');

  // Approve has no dialog: its failure shows above the table, naming the row.
  const approveSave = useSaveFailure({ fallback: 'Could not approve', fields: NO_SERVER_FIELDS });
  const dialogSave = useSaveFailure({
    fallback: 'The change could not be saved',
    fields: NO_SERVER_FIELDS,
  });

  const approve = async (row: StaffSubdomainRow) => {
    setBusy(true);
    approveSave.clear();
    try {
      await apiClient.post(API.ADMIN.subdomainApprove(row.id));
      router.refresh();
    } catch (err) {
      approveSave.report(err, `Couldn't approve "${row.name}"`);
    } finally {
      setBusy(false);
    }
  };

  const confirm = async (open: NonNullable<Dialog>) => {
    if (
      open.kind === 'refuse' &&
      dialogSave.block(
        reason.trim() ? [] : [{ field: 'refuse-reason', message: 'Say why the name is refused' }]
      )
    ) {
      return;
    }
    setBusy(true);
    dialogSave.clear();
    try {
      if (open.kind === 'refuse') {
        await apiClient.post(API.ADMIN.subdomainRefuse(open.row.id), {
          body: { reason: reason.trim() },
        });
      } else {
        await apiClient.post(API.ADMIN.subdomainRevoke(open.row.id));
      }
      setDialog(null);
      setReason('');
      router.refresh();
    } catch (err) {
      dialogSave.report(err);
    } finally {
      setBusy(false);
    }
  };

  const committed = useCommittedDialog({
    open: !!dialog,
    pending: busy,
    onClose: () => {
      setDialog(null);
      setReason('');
    },
    clear: dialogSave.clear,
  });

  const columns = showOrg ? 6 : 5;

  return (
    <div className="space-y-3">
      <SaveError failure={approveSave.failure} />
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              {showOrg && <TableHead>Organisation</TableHead>}
              <TableHead>Status</TableHead>
              <TableHead>Claimed by</TableHead>
              <TableHead>Claimed</TableHead>
              <TableHead className="w-48">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={columns} className="text-muted-foreground py-8 text-center">
                  {empty}
                </TableCell>
              </TableRow>
            ) : (
              rows.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="font-mono">{row.name}</TableCell>
                  {showOrg && (
                    <TableCell>
                      <Link href={`/admin/orgs/${row.org.id}`} className="hover:underline">
                        {row.org.name}
                      </Link>
                    </TableCell>
                  )}
                  <TableCell>
                    <Badge
                      variant={row.primary ? 'default' : 'outline'}
                      className="px-1.5 py-0 text-[10px]"
                    >
                      {row.status === 'HELD_FOR_REVIEW'
                        ? 'Awaiting review'
                        : row.primary
                          ? 'Primary'
                          : 'Live'}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    {row.claimedBy ? row.claimedBy.name || 'Unnamed' : 'Deleted account'}
                  </TableCell>
                  <TableCell>{dateOf(row.createdAt)}</TableCell>
                  <TableCell className="space-x-2 text-right">
                    {row.status === 'HELD_FOR_REVIEW' ? (
                      <>
                        <Button size="sm" disabled={busy} onClick={() => void approve(row)}>
                          Approve
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy}
                          onClick={() => setDialog({ kind: 'refuse', row })}
                        >
                          Refuse
                        </Button>
                      </>
                    ) : (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => setDialog({ kind: 'revoke', row })}
                      >
                        Revoke
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      <AlertDialog open={!!dialog} onOpenChange={committed.onOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {dialog?.kind === 'refuse' ? `Refuse ${dialog.row.name}?` : null}
              {dialog?.kind === 'revoke' ? `Revoke ${dialog.row.name}?` : null}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {dialog?.kind === 'refuse'
                ? `${dialog.row.org.name} loses the name and it is freed now, for any organisation to claim. The organisation is not told why.`
                : null}
              {dialog?.kind === 'revoke'
                ? `${dialog.row.name} stops opening ${dialog.row.org.name}'s pages now. No organisation can claim it for 90 days, and ${dialog.row.org.name} cannot take it back.${
                    dialog.row.primary
                      ? ' It is the primary: the organisation’s oldest other live name, if it has one, becomes primary, and its owners are emailed.'
                      : ''
                  }`
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {dialog?.kind === 'refuse' && (
            <div className="space-y-2">
              <Label htmlFor="refuse-reason" className="flex items-center gap-1">
                Reason{' '}
                <FieldHelp title="Why the name is refused">
                  <p>
                    Kept on the audit log entry for this refusal, so other staff can see why. The
                    organisation does not see it.
                  </p>
                  <p className="mt-2">To stop every organisation claiming it, block the name.</p>
                </FieldHelp>
              </Label>
              <Textarea
                id="refuse-reason"
                rows={3}
                maxLength={REASON_MAX}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </div>
          )}
          <SaveError failure={dialogSave.failure} />
          <AlertDialogFooter>
            <AlertDialogCancel {...committed.cancelProps}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              {...committed.actionProps()}
              onClick={(e) =>
                committed.confirm(e, () => {
                  if (dialog) void confirm(dialog);
                })
              }
            >
              {dialog?.kind === 'refuse' ? 'Refuse' : 'Revoke'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
