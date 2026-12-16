'use client';

/**
 * This organisation's subdomains (§140 t-1137): how many it uses of its
 * limit, the claim form, its names with their status, and the names it
 * released that are still held.
 *
 * Over `/api/v1/orgs/[id]/subdomains`. Make primary is `PATCH …/[subdomainId]`
 * and release is `DELETE …/[subdomainId]`; the API decides (the primary
 * cannot be released while another live name exists, and released names are
 * capped at the limit) and its refusal is shown in plain words. The data
 * comes from the server page; every change refreshes it.
 */

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useFormatter, useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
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
import { SubdomainClaimForm } from '@/components/admin/domains/subdomain-claim-form';
import { apiClient, APIClientError } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { useCommittedDialog } from '@/lib/hooks/use-committed-dialog';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';
import { SectionCard } from '@/components/admin/page-parts/section-card';
import { TableCard } from '@/components/admin/page-parts/table-card';

/** One name as `GET /api/v1/orgs/[id]/subdomains` returns it. */
export interface OrgSubdomainRow {
  id: string;
  name: string;
  status: 'LIVE' | 'HELD_FOR_REVIEW';
  primary: boolean;
  liveAt: string | null;
  createdAt: string;
}

/** One released name still held. */
export interface OrgSubdomainHoldRow {
  name: string;
  heldUntil: string;
  reclaimable: boolean;
}

/** What `GET /api/v1/orgs/[id]/subdomains` answers. */
export interface OrgSubdomainsData {
  subdomains: OrgSubdomainRow[];
  holds: OrgSubdomainHoldRow[];
  used: number | null;
  limit: number | null;
}

export interface OrgSubdomainsProps {
  orgId: string;
  data: OrgSubdomainsData;
}

export function OrgSubdomains({ orgId, data }: OrgSubdomainsProps) {
  const t = useTranslations('admin.domains');
  const tShell = useTranslations('admin.shell');
  const format = useFormatter();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [releasing, setReleasing] = useState<OrgSubdomainRow | null>(null);
  const when = (iso: string) => format.dateTime(new Date(iso), 'short');

  // Make primary is a row action with no dialog: its failure shows above the
  // table, naming the row. Release is confirmed, so its failure shows there.
  const primarySave = useSaveFailure({
    fallback: t('list.changeFailed'),
    fields: NO_SERVER_FIELDS,
  });
  const releaseSave = useSaveFailure({
    fallback: t('list.releaseFailed', { name: releasing?.name ?? '' }),
    fields: NO_SERVER_FIELDS,
  });

  const makePrimary = async (row: OrgSubdomainRow) => {
    setBusy(true);
    primarySave.clear();
    try {
      await apiClient.patch(API.ORGS.subdomain(orgId, row.id), { body: { primary: true } });
      router.refresh();
    } catch (err) {
      primarySave.report(err, t('list.primaryFailed', { name: row.name }));
    } finally {
      setBusy(false);
    }
  };

  const release = async (row: OrgSubdomainRow) => {
    setBusy(true);
    releaseSave.clear();
    try {
      await apiClient.delete(API.ORGS.subdomain(orgId, row.id));
      setReleasing(null);
      router.refresh();
    } catch (err) {
      if (err instanceof APIClientError && err.code === 'SUBDOMAIN_PRIMARY_IN_USE') {
        releaseSave.show(t('list.primaryInUse'));
      } else if (err instanceof APIClientError && err.code === 'SUBDOMAIN_HOLD_LIMIT') {
        releaseSave.show(t('list.holdLimit'));
      } else {
        releaseSave.report(err);
      }
    } finally {
      setBusy(false);
    }
  };

  const releaseDialog = useCommittedDialog({
    open: !!releasing,
    pending: busy,
    onClose: () => setReleasing(null),
    clear: releaseSave.clear,
  });

  return (
    <div className="space-y-6">
      {/* A limit that cannot be read refuses every claim, so no form is offered. */}
      <SectionCard as="div">
        {data.used !== null && data.limit !== null ? (
          <div className="space-y-4">
            <p className="text-sm">{t('usage', { used: data.used, limit: data.limit })}</p>
            <SubdomainClaimForm orgId={orgId} />
          </div>
        ) : (
          <p className="text-sm">{t('usageUnknown')}</p>
        )}
      </SectionCard>

      <div className="space-y-3">
        <SaveError failure={primarySave.failure} />
        <TableCard label={t('title')}>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('list.name')}</TableHead>
                <TableHead>{t('list.status')}</TableHead>
                <TableHead>{t('list.since')}</TableHead>
                <TableHead className="w-48">
                  <span className="sr-only">{tShell('actions')}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.subdomains.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={4} className="text-muted-foreground py-8 text-center">
                    {t('list.empty')}
                  </TableCell>
                </TableRow>
              ) : (
                data.subdomains.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell className="font-mono">{row.name}</TableCell>
                    <TableCell>
                      {row.status === 'HELD_FOR_REVIEW' ? (
                        <span className="flex items-center gap-1">
                          <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                            {t('list.awaitingReview')}
                          </Badge>
                          <FieldHelp title={t('list.awaitingReview')}>
                            <p>{t('list.awaitingReviewHelp')}</p>
                          </FieldHelp>
                        </span>
                      ) : (
                        <Badge
                          variant={row.primary ? 'default' : 'outline'}
                          className="px-1.5 py-0 text-[10px]"
                        >
                          {row.primary ? t('list.primary') : t('list.live')}
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell>{when(row.liveAt ?? row.createdAt)}</TableCell>
                    <TableCell className="space-x-2 text-right">
                      {row.status === 'LIVE' && !row.primary && (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy}
                          onClick={() => void makePrimary(row)}
                        >
                          {t('list.makePrimary')}
                        </Button>
                      )}
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => setReleasing(row)}
                      >
                        {t('list.release')}
                      </Button>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </TableCard>
      </div>

      {data.holds.length > 0 && (
        <TableCard
          label={t('holds.title')}
          title={t('holds.title')}
          description={t('holds.description')}
        >
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('holds.name')}</TableHead>
                <TableHead>{t('holds.heldUntil')}</TableHead>
                <TableHead>
                  <span className="sr-only">{t('list.status')}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.holds.map((hold) => (
                <TableRow key={hold.name}>
                  <TableCell className="font-mono">{hold.name}</TableCell>
                  <TableCell>{when(hold.heldUntil)}</TableCell>
                  <TableCell className="text-muted-foreground text-sm">
                    {hold.reclaimable ? t('holds.canReclaim') : t('holds.revoked')}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableCard>
      )}

      <AlertDialog open={!!releasing} onOpenChange={releaseDialog.onOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('list.releaseTitle', { name: releasing?.name ?? '' })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {releasing?.status === 'HELD_FOR_REVIEW'
                ? t('list.releaseAwaiting', { name: releasing.name })
                : t('list.releaseLive', { name: releasing?.name ?? '' })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <SaveError failure={releaseSave.failure} />
          <AlertDialogFooter>
            <AlertDialogCancel {...releaseDialog.cancelProps}>{tShell('cancel')}</AlertDialogCancel>
            <AlertDialogAction
              {...releaseDialog.actionProps()}
              onClick={(e) =>
                releaseDialog.confirm(e, () => {
                  if (releasing) void release(releasing);
                })
              }
            >
              {t('list.release')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
