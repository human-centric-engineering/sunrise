'use client';

/**
 * WebhooksTable
 *
 * Admin list view for webhook subscriptions. Supports:
 *   - Active/inactive filter
 *   - Pagination
 *   - Delete with confirmation
 */

import { StaleSaveNotice } from '@/components/admin/orchestration/stale-save-notice';
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ChevronLeft, ChevronRight, Edit, MoreHorizontal, Plus, Trash2 } from 'lucide-react';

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
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Switch } from '@/components/ui/switch';
import { SaveError } from '@/components/forms/form-error';
import { apiClient, APIClientError } from '@/lib/api/client';
import { isStaleSave } from '@/lib/errors/save-error';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';
import { useCommittedDialog } from '@/lib/hooks/use-committed-dialog';
import { API } from '@/lib/api/endpoints';
import { parseApiResponse } from '@/lib/api/parse-response';
import { formatEventLabel } from '@/lib/orchestration/webhooks/event-labels';
import { parsePaginationMeta } from '@/lib/validations/common';
import type { PaginationMeta } from '@/types/api';
import { TableCard } from '@/components/admin/page-parts/table-card';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface WebhookListItem {
  id: string;
  url: string;
  events: string[];
  agentIds: string[];
  workflowIds: string[];
  isActive: boolean;
  description: string | null;
  /** Null once the admin who created it was erased (t-782); it keeps running. */
  createdBy?: string | null;
  createdAt: string;
  updatedAt: string;
  _count: { deliveries: number };
  /** Sent back as If-Match by the active toggle (§122 t-899). */
  version: string;
}

export interface WebhooksTableProps {
  initialWebhooks: WebhookListItem[];
  initialMeta: PaginationMeta;
}

// ─── Component ──────────────────────────────────────────────────────────────

export function WebhooksTable({ initialWebhooks, initialMeta }: WebhooksTableProps) {
  const router = useRouter();
  const [webhooks, setWebhooks] = useState(initialWebhooks);
  const [meta, setMeta] = useState(initialMeta);
  const [activeFilter, setActiveFilter] = useState('all');
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  // A toggle refused because the row changed since the list loaded it.
  // Counts refusals, so each one remounts the notice and brings it into view (§124).
  const [stale, setStale] = useState(0);
  // Rows with a toggle in flight: a second click would carry the version from
  // before the first, and be refused as stale by the change it just made.
  const [toggling, setToggling] = useState<ReadonlySet<string>>(new Set());
  const [deleteTarget, setDeleteTarget] = useState<WebhookListItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  // A row toggle the server refused (not stale): shown above the table (§124).
  const rowSave = useSaveFailure({
    fallback: 'Could not update webhook. Try again.',
    fields: NO_SERVER_FIELDS,
  });
  // A delete the server refused: shown inside its dialog, which stays open.
  const deleteSave = useSaveFailure({
    fallback: 'Could not delete webhook. Try again.',
    fields: NO_SERVER_FIELDS,
  });

  const fetchPage = useCallback(
    async (page: number) => {
      setLoading(true);
      setListError(null);
      setStale(0);
      try {
        const params = new URLSearchParams({ page: String(page), limit: String(meta.limit) });
        if (activeFilter !== 'all') params.set('isActive', activeFilter);
        const res = await fetch(`${API.ADMIN.ORCHESTRATION.WEBHOOKS}?${params}`);
        const body = await parseApiResponse<WebhookListItem[]>(res);
        if (body.success) {
          setWebhooks(body.data);
          setMeta(parsePaginationMeta(body.meta) ?? meta);
        }
      } catch (err) {
        setListError(err instanceof APIClientError ? err.message : 'Failed to load webhooks');
      } finally {
        setLoading(false);
      }
    },
    [activeFilter, meta]
  );

  useEffect(() => {
    void fetchPage(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeFilter]);

  const handleDelete = async () => {
    if (!deleteTarget) return;
    deleteSave.clear();
    setDeleting(true);
    try {
      await apiClient.delete(API.ADMIN.ORCHESTRATION.webhookById(deleteTarget.id));
      setDeleteTarget(null);
      void fetchPage(meta.page);
    } catch (err) {
      deleteSave.report(err);
    } finally {
      setDeleting(false);
    }
  };

  // Committed while the delete runs: Escape and outside clicks wait for it.
  const deleteDialog = useCommittedDialog({
    open: !!deleteTarget,
    pending: deleting,
    onClose: () => setDeleteTarget(null),
    clear: deleteSave.clear,
  });

  const { clear: clearRowSave, report: reportRowSave } = rowSave;
  const handleToggleActive = useCallback(
    async (wh: WebhookListItem, nextActive: boolean) => {
      clearRowSave();
      setToggling((prev) => new Set(prev).add(wh.id));
      setWebhooks((prev) => prev.map((w) => (w.id === wh.id ? { ...w, isActive: nextActive } : w)));
      try {
        const saved = await apiClient.patch<{ version: string }>(
          API.ADMIN.ORCHESTRATION.webhookById(wh.id),
          { body: { isActive: nextActive }, options: { headers: { 'If-Match': wh.version } } }
        );
        setWebhooks((prev) =>
          prev.map((w) => (w.id === wh.id ? { ...w, version: saved.version } : w))
        );
      } catch (err) {
        setWebhooks((prev) =>
          prev.map((w) => (w.id === wh.id ? { ...w, isActive: wh.isActive } : w))
        );
        if (isStaleSave(err)) {
          setStale((n) => n + 1);
          return;
        }
        reportRowSave(err, `Couldn't update "${wh.url}"`);
      } finally {
        setToggling((prev) => {
          const next = new Set(prev);
          next.delete(wh.id);
          return next;
        });
      }
    },
    [clearRowSave, reportRowSave]
  );

  const truncateUrl = (url: string, max = 50) => (url.length > max ? url.slice(0, max) + '…' : url);

  return (
    <div className="space-y-4">
      {/* Toolbar */}

      {listError && (
        <div className="border-destructive/50 bg-destructive/5 text-destructive rounded-md border px-3 py-2 text-sm">
          {listError}
        </div>
      )}
      {stale > 0 && (
        <StaleSaveNotice
          key={stale}
          what="That subscription"
          onReload={() => void fetchPage(meta.page)}
        />
      )}
      <SaveError failure={rowSave.failure} />

      {/* Table */}
      <TableCard
        label="Event subscriptions"
        toolbar={
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Select value={activeFilter} onValueChange={setActiveFilter}>
                <SelectTrigger className="w-36">
                  <SelectValue placeholder="Status" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All</SelectItem>
                  <SelectItem value="true">Active</SelectItem>
                  <SelectItem value="false">Inactive</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <Button asChild>
              <Link href="/admin/orchestration/event-subscriptions/new">
                <Plus className="mr-2 h-4 w-4" />
                New subscription
              </Link>
            </Button>
          </div>
        }
        footer={
          meta.totalPages > 1 ? (
            <>
              <span className="text-muted-foreground">
                Page {meta.page} of {meta.totalPages} ({meta.total} total)
              </span>
              <div className="flex gap-1">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={meta.page <= 1 || loading}
                  onClick={() => void fetchPage(meta.page - 1)}
                >
                  <ChevronLeft className="mr-1 h-4 w-4" /> Prev
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={meta.page >= meta.totalPages || loading}
                  onClick={() => void fetchPage(meta.page + 1)}
                >
                  Next <ChevronRight className="ml-1 h-4 w-4" />
                </Button>
              </div>
            </>
          ) : undefined
        }
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>URL</TableHead>
              <TableHead>Events</TableHead>
              <TableHead className="text-center">Deliveries</TableHead>
              <TableHead className="text-center">Active</TableHead>
              <TableHead>Created</TableHead>
              <TableHead className="w-10" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {webhooks.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="text-muted-foreground py-8 text-center">
                  {loading ? 'Loading…' : 'No event subscriptions yet.'}
                </TableCell>
              </TableRow>
            ) : (
              webhooks.map((wh) => (
                <TableRow key={wh.id} className={loading ? 'opacity-50' : ''}>
                  <TableCell>
                    <Link
                      href={`/admin/orchestration/event-subscriptions/${wh.id}`}
                      className="font-mono text-sm hover:underline"
                    >
                      {truncateUrl(wh.url)}
                    </Link>
                    {wh.description && (
                      <p className="text-muted-foreground text-xs">{wh.description}</p>
                    )}
                    {wh.createdBy === null && (
                      <Badge
                        variant="outline"
                        className="mt-1 text-[10px]"
                        title="The admin who created this subscription has been erased. It still sends events. Edit it or switch it off here."
                      >
                        Creator erased
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                      {wh.events.slice(0, 3).map((e) => (
                        <Badge key={e} variant="secondary" className="text-[10px]">
                          {formatEventLabel(e)}
                        </Badge>
                      ))}
                      {wh.events.length > 3 && (
                        <Badge variant="outline" className="text-[10px]">
                          +{wh.events.length - 3}
                        </Badge>
                      )}
                      {(wh.agentIds?.length ?? 0) + (wh.workflowIds?.length ?? 0) > 0 && (
                        <Badge
                          variant="outline"
                          className="text-[10px]"
                          title={`Scoped to ${wh.agentIds?.length ?? 0} agent(s), ${wh.workflowIds?.length ?? 0} workflow(s)`}
                        >
                          Scoped
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="text-center text-sm tabular-nums">
                    {wh._count.deliveries}
                  </TableCell>
                  <TableCell className="text-center">
                    <Switch
                      checked={wh.isActive}
                      disabled={toggling.has(wh.id)}
                      onCheckedChange={(v) => void handleToggleActive(wh, v)}
                      aria-label={`Toggle ${truncateUrl(wh.url, 30)} active`}
                    />
                  </TableCell>
                  <TableCell className="text-muted-foreground text-sm">
                    {new Date(wh.createdAt).toLocaleDateString()}
                  </TableCell>
                  <TableCell>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" className="h-8 w-8 p-0">
                          <span className="sr-only">Row actions</span>
                          <MoreHorizontal className="h-4 w-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuLabel>Actions</DropdownMenuLabel>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          onClick={() =>
                            router.push(`/admin/orchestration/event-subscriptions/${wh.id}`)
                          }
                        >
                          <Edit className="mr-2 h-4 w-4" />
                          Edit
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          className="text-tone-danger-foreground"
                          onClick={() => setDeleteTarget(wh)}
                        >
                          <Trash2 className="mr-2 h-4 w-4" />
                          Delete
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </TableCard>

      {/* Pagination */}

      {/* Delete confirmation */}
      <AlertDialog open={!!deleteTarget} onOpenChange={deleteDialog.onOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete subscription?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete the event subscription to{' '}
              <code className="text-xs">{deleteTarget?.url}</code>. This action cannot be undone.
              Its delivery history is kept, as the record of where its events went, until retention
              prunes it.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <SaveError failure={deleteSave.failure} />
          <AlertDialogFooter>
            <AlertDialogCancel {...deleteDialog.cancelProps}>Cancel</AlertDialogCancel>
            {/* Stays open on failure, so the error inside it can be read (§124). */}
            <AlertDialogAction
              {...deleteDialog.actionProps()}
              onClick={(e) => deleteDialog.confirm(e, handleDelete)}
              className="bg-destructive"
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
