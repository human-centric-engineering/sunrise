'use client';

/**
 * WorkflowsTable — admin list view for AI workflows.
 *
 * Modelled on `AgentsTable` but simpler: no bulk export, no per-row
 * lazy fetch (Phase 5.1a focuses on the builder, not reporting).
 *
 * Features:
 *   - Debounced search (300 ms) against the `q` query param.
 *   - Template badge + pattern-count chip per row.
 *   - Optimistic `isActive` Switch that reverts on failure.
 *   - Row actions dropdown: Edit, Delete (soft-delete via DELETE).
 *   - Client-side sort by name or createdAt (server returns createdAt desc).
 */

import type { AiWorkflowListItem } from '@/types/orchestration';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Edit,
  Loader2,
  MoreHorizontal,
  Plus,
  Search,
  Shield,
  Trash2,
} from 'lucide-react';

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
import { Tip } from '@/components/ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { SaveError } from '@/components/forms/form-error';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';
import { useCommittedDialog } from '@/lib/hooks/use-committed-dialog';
import { parseApiResponse } from '@/lib/api/parse-response';
import { parsePaginationMeta } from '@/lib/validations/common';
import type { PaginationMeta } from '@/types/api';
import { TableCard } from '@/components/admin/page-parts/table-card';

export interface WorkflowsTableProps {
  initialWorkflows: AiWorkflowListItem[];
  initialMeta: PaginationMeta;
  /** Set when the server page's initial fetch failed. */
  initialError?: string | null;
}

type SortField = 'createdAt' | 'name';

export function WorkflowsTable({
  initialWorkflows,
  initialMeta,
  initialError,
}: WorkflowsTableProps) {
  const router = useRouter();
  const [workflows, setWorkflows] = useState(initialWorkflows);
  const [meta, setMeta] = useState(initialMeta);
  const [search, setSearch] = useState('');
  const [sortField, setSortField] = useState<SortField>('createdAt');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');
  const [showTemplates, setShowTemplates] = useState(true);
  const [isLoading, setIsLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(initialError ?? null);
  const [deleteTarget, setDeleteTarget] = useState<AiWorkflowListItem | null>(null);
  // A refused delete: shown inside its dialog, which stays open (§124).
  const deleteSave = useSaveFailure({
    fallback: 'Delete failed. Try again in a moment.',
    fields: NO_SERVER_FIELDS,
  });
  // A refused row toggle or duplicate: shown in the box above the table,
  // naming the workflow, since the box can be far from its row.
  const rowSave = useSaveFailure({ fallback: 'Try again.', fields: NO_SERVER_FIELDS });
  const { clear: clearDeleteSave, report: reportDeleteSave } = deleteSave;
  const { clear: clearRowSave, show: showRowSave, report: reportRowSave } = rowSave;
  const [deleting, setDeleting] = useState(false);
  const searchTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    return () => {
      if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    };
  }, []);

  const fetchWorkflows = useCallback(
    async (
      page = 1,
      overrides?: {
        search?: string;
        showTemplates?: boolean;
      }
    ) => {
      setIsLoading(true);
      setListError(null);
      try {
        const searchValue = overrides?.search !== undefined ? overrides.search : search;
        const templatesVisible =
          overrides?.showTemplates !== undefined ? overrides.showTemplates : showTemplates;
        const params = new URLSearchParams({
          page: String(page),
          limit: String(meta.limit),
        });
        if (searchValue) params.set('q', searchValue);
        if (!templatesVisible) params.set('isTemplate', 'false');

        const res = await fetch(`${API.ADMIN.ORCHESTRATION.WORKFLOWS}?${params.toString()}`, {
          credentials: 'same-origin',
        });
        if (!res.ok) throw new Error('list failed');

        const body = await parseApiResponse<AiWorkflowListItem[]>(res);
        if (!body.success) throw new Error('list failed');

        setWorkflows(body.data);

        const parsedMeta = parsePaginationMeta(body.meta);
        if (parsedMeta) setMeta(parsedMeta);
      } catch {
        setListError('Could not load workflows. Try refreshing the page.');
      } finally {
        setIsLoading(false);
      }
    },
    [meta.limit, search, showTemplates]
  );

  const handleSearch = useCallback(
    (value: string) => {
      setSearch(value);
      if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
      searchTimeoutRef.current = setTimeout(() => {
        void fetchWorkflows(1, { search: value });
      }, 300);
    },
    [fetchWorkflows]
  );

  const handleToggleTemplates = useCallback(
    (visible: boolean) => {
      setShowTemplates(visible);
      void fetchWorkflows(1, { showTemplates: visible });
    },
    [fetchWorkflows]
  );

  const handleSort = useCallback(
    (field: SortField) => {
      const nextOrder: 'asc' | 'desc' =
        sortField === field ? (sortOrder === 'asc' ? 'desc' : 'asc') : 'desc';
      setSortField(field);
      setSortOrder(nextOrder);
      void fetchWorkflows(meta.page);
    },
    [fetchWorkflows, meta.page, sortField, sortOrder]
  );

  const handlePage = useCallback(
    (page: number) => {
      void fetchWorkflows(page);
    },
    [fetchWorkflows]
  );

  const handleToggleStatus = useCallback(
    async (workflow: AiWorkflowListItem, nextActive: boolean) => {
      clearRowSave();
      setWorkflows((prev) =>
        prev.map((w) => (w.id === workflow.id ? { ...w, isActive: nextActive } : w))
      );
      try {
        await apiClient.patch(API.ADMIN.ORCHESTRATION.workflowById(workflow.id), {
          body: { isActive: nextActive },
        });
      } catch (err) {
        setWorkflows((prev) =>
          prev.map((w) => (w.id === workflow.id ? { ...w, isActive: workflow.isActive } : w))
        );
        reportRowSave(err, `Couldn't update "${workflow.name}"`);
      }
    },
    [clearRowSave, reportRowSave]
  );

  const handleDelete = useCallback(async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    clearDeleteSave();
    try {
      await apiClient.delete(API.ADMIN.ORCHESTRATION.workflowById(deleteTarget.id));
      setDeleteTarget(null);
      void fetchWorkflows(meta.page);
    } catch (err) {
      reportDeleteSave(err);
    } finally {
      setDeleting(false);
    }
  }, [deleteTarget, fetchWorkflows, meta.page, clearDeleteSave, reportDeleteSave]);

  // Committed while the delete runs: Escape and outside clicks wait for it.
  const deleteDialog = useCommittedDialog({
    open: !!deleteTarget,
    pending: deleting,
    onClose: () => setDeleteTarget(null),
    clear: clearDeleteSave,
  });

  const handleDuplicate = useCallback(
    async (workflow: AiWorkflowListItem) => {
      setIsLoading(true);
      clearRowSave();
      try {
        // Fetch the full workflow to get its definition. Definition is now
        // sourced from the in-progress draft (preferred) or the published
        // version's snapshot — whichever the admin would see in the builder.
        const full = await apiClient.get<{
          draftDefinition: unknown;
          publishedVersion: { snapshot: unknown } | null;
          definitionVersion: string;
          patternsUsed: string[];
          isTemplate: boolean;
          metadata: unknown;
        }>(API.ADMIN.ORCHESTRATION.workflowById(workflow.id));

        const sourceDefinition = full.draftDefinition ?? full.publishedVersion?.snapshot;
        if (!sourceDefinition) {
          showRowSave(`Workflow "${workflow.name}" has no definition to duplicate.`);
          return;
        }

        const created = await apiClient.post<{ id: string }>(API.ADMIN.ORCHESTRATION.WORKFLOWS, {
          body: {
            name: `${workflow.name} (copy)`,
            slug: `${workflow.slug}-copy-${Date.now()}`,
            description: workflow.description ?? '',
            workflowDefinition: sourceDefinition,
            // Refused if the source moved on, an erasure included, since the
            // read above (§122 t-900).
            copiedFrom: { workflowId: workflow.id, definitionVersion: full.definitionVersion },
            patternsUsed: full.patternsUsed,
            isActive: false,
            isTemplate: false,
            metadata: full.metadata,
          },
        });
        router.push(`/admin/orchestration/workflows/${created.id}`);
      } catch (err) {
        reportRowSave(err, `Couldn't duplicate "${workflow.name}"`);
      } finally {
        setIsLoading(false);
      }
    },
    [router, clearRowSave, reportRowSave, showRowSave]
  );

  // Group rows by category before applying the user's sort: bespoke
  // (non-system, non-template) app workflows first, then system workflows,
  // then templates. Within each group, fall back to the active sort field.
  const sortedWorkflows = useMemo(() => {
    const categoryRank = (w: AiWorkflowListItem): number => {
      if (w.isSystem) return 1;
      if (w.isTemplate) return 2;
      return 0;
    };
    return [...workflows].sort((a, b) => {
      const ra = categoryRank(a);
      const rb = categoryRank(b);
      if (ra !== rb) return ra - rb;
      const av = sortField === 'name' ? a.name.toLowerCase() : new Date(a.createdAt).getTime();
      const bv = sortField === 'name' ? b.name.toLowerCase() : new Date(b.createdAt).getTime();
      if (av < bv) return sortOrder === 'asc' ? -1 : 1;
      if (av > bv) return sortOrder === 'asc' ? 1 : -1;
      return 0;
    });
  }, [workflows, sortField, sortOrder]);

  const renderSortIcon = (field: SortField) => {
    if (sortField !== field) return <ArrowUpDown className="ml-2 h-4 w-4" />;
    return sortOrder === 'asc' ? (
      <ArrowUp className="ml-2 h-4 w-4" />
    ) : (
      <ArrowDown className="ml-2 h-4 w-4" />
    );
  };

  return (
    <div className="space-y-4">
      {listError && (
        <div className="border-destructive/50 bg-destructive/5 text-destructive rounded-md border px-3 py-2 text-sm">
          {listError}
        </div>
      )}
      <SaveError failure={rowSave.failure} />

      <TableCard
        label="Workflows"
        toolbar={
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-1 items-center gap-3">
              <div className="relative max-w-sm flex-1">
                {isLoading ? (
                  <Loader2 className="text-muted-foreground absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 animate-spin" />
                ) : (
                  <Search className="text-muted-foreground absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2" />
                )}
                <Input
                  placeholder="Search workflows..."
                  value={search}
                  onChange={(e) => handleSearch(e.target.value)}
                  className="pl-9"
                />
              </div>
              <Tip label={showTemplates ? 'Hide template workflows' : 'Show template workflows'}>
                <Button
                  variant={showTemplates ? 'secondary' : 'outline'}
                  size="sm"
                  onClick={() => handleToggleTemplates(!showTemplates)}
                >
                  Templates
                </Button>
              </Tip>
            </div>
            <Button asChild size="sm">
              <Link href="/admin/orchestration/workflows/new">
                <Plus className="mr-2 h-4 w-4" />
                New workflow
              </Link>
            </Button>
          </div>
        }
        footer={
          <>
            <p className="text-muted-foreground text-sm">
              Showing {workflows.length === 0 ? 0 : (meta.page - 1) * meta.limit + 1} to{' '}
              {Math.min(meta.page * meta.limit, meta.total)} of {meta.total} workflows
            </p>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => handlePage(meta.page - 1)}
                disabled={meta.page <= 1 || isLoading}
              >
                <ChevronLeft className="h-4 w-4" />
                Previous
              </Button>
              <span className="text-sm">
                Page {meta.page} of {meta.totalPages}
              </span>
              <Button
                variant="outline"
                size="sm"
                onClick={() => handlePage(meta.page + 1)}
                disabled={meta.page >= meta.totalPages || isLoading}
              >
                Next
                <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          </>
        }
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>
                <Tip label="Sort by workflow name">
                  <Button variant="ghost" className="-ml-4 h-8" onClick={() => handleSort('name')}>
                    Name
                    {renderSortIcon('name')}
                  </Button>
                </Tip>
              </TableHead>
              <TableHead>
                <Tip label="URL-safe identifier used in API calls and URLs">
                  <span>Slug</span>
                </Tip>
              </TableHead>
              <TableHead>
                <Tip label="A short summary of what this workflow does">
                  <span>Description</span>
                </Tip>
              </TableHead>
              <TableHead className="text-center">
                <Tip label="Number of pattern blocks (steps) in this workflow">
                  <span>Patterns</span>
                </Tip>
              </TableHead>
              <TableHead className="text-center">
                <Tip label="System workflows are platform-managed. Templates appear in the 'Use template' menu.">
                  <span>Type</span>
                </Tip>
              </TableHead>
              <TableHead className="text-right">
                <Tip label="Total times this workflow has been executed">
                  <span>Runs</span>
                </Tip>
              </TableHead>
              <TableHead className="text-center">
                <Tip label="Whether this workflow is active and available for execution">
                  <span>Status</span>
                </Tip>
              </TableHead>
              <TableHead className="w-10" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading && sortedWorkflows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={8} className="h-24 text-center">
                  Loading…
                </TableCell>
              </TableRow>
            ) : sortedWorkflows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={8} className="h-24 text-center">
                  No workflows found. Click{' '}
                  <Link href="/admin/orchestration/workflows/new" className="font-medium underline">
                    New workflow
                  </Link>{' '}
                  to build one.
                </TableCell>
              </TableRow>
            ) : (
              sortedWorkflows.map((workflow) => (
                <TableRow key={workflow.id}>
                  <TableCell className="font-medium">
                    <Link
                      href={`/admin/orchestration/workflows/${workflow.id}`}
                      className="hover:underline"
                    >
                      {workflow.name}
                    </Link>
                  </TableCell>
                  <TableCell className="text-muted-foreground font-mono text-xs">
                    {workflow.slug}
                  </TableCell>
                  <TableCell className="text-muted-foreground max-w-xs truncate text-xs">
                    {workflow.description || '—'}
                  </TableCell>
                  <TableCell className="text-center">
                    <Badge variant="secondary">{workflow.patternsUsed.length}</Badge>
                  </TableCell>
                  <TableCell className="text-center">
                    {workflow.isSystem ? (
                      <Tip label="System workflow — used internally by the platform. Cannot be deleted or deactivated.">
                        <Badge
                          variant="secondary"
                          className="gap-1 px-1.5 py-0 text-[10px] font-medium"
                        >
                          <Shield className="h-3 w-3" />
                          System
                        </Badge>
                      </Tip>
                    ) : workflow.isTemplate ? (
                      <Badge title='This workflow appears in the "Use template" menu when creating new workflows'>
                        Template
                      </Badge>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {workflow._count.executions === 0 ? (
                      <span className="text-muted-foreground">0</span>
                    ) : (
                      <Link
                        href={`/admin/orchestration/executions?workflowId=${workflow.id}`}
                        className="hover:underline"
                        title="View executions for this workflow"
                      >
                        {workflow._count.executions}
                      </Link>
                    )}
                  </TableCell>
                  <TableCell className="text-center">
                    {workflow.isSystem ? (
                      <Tip label="System workflows cannot be deactivated">
                        <span className="inline-block">
                          <Switch
                            checked={workflow.isActive}
                            disabled
                            aria-label={`${workflow.name} is a system workflow`}
                          />
                        </span>
                      </Tip>
                    ) : (
                      <Switch
                        checked={workflow.isActive}
                        onCheckedChange={(v) => void handleToggleStatus(workflow, v)}
                        aria-label={`Toggle ${workflow.name} active`}
                      />
                    )}
                  </TableCell>
                  <TableCell className="text-right">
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
                            router.push(`/admin/orchestration/workflows/${workflow.id}`)
                          }
                        >
                          <Edit className="mr-2 h-4 w-4" />
                          Edit
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => void handleDuplicate(workflow)}>
                          <Copy className="mr-2 h-4 w-4" />
                          Duplicate
                        </DropdownMenuItem>
                        {!workflow.isSystem && (
                          <>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              className="text-tone-danger-foreground"
                              onClick={() => setDeleteTarget(workflow)}
                            >
                              <Trash2 className="mr-2 h-4 w-4" />
                              Delete
                            </DropdownMenuItem>
                          </>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </TableCard>

      <AlertDialog open={!!deleteTarget} onOpenChange={deleteDialog.onOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete workflow</AlertDialogTitle>
            <AlertDialogDescription>
              This soft-deletes <strong>{deleteTarget?.name}</strong> — the workflow becomes
              inactive and is hidden from default lists, but its definition and execution history
              are preserved. You can reactivate it by flipping its status switch back on.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <SaveError failure={deleteSave.failure} />
          <AlertDialogFooter>
            <AlertDialogCancel {...deleteDialog.cancelProps}>Cancel</AlertDialogCancel>
            {/* Closes only on success, so a refusal can be read inside it (§124). */}
            <AlertDialogAction
              {...deleteDialog.actionProps()}
              onClick={(e) => deleteDialog.confirm(e, handleDelete)}
              className="bg-destructive"
            >
              {deleting ? 'Deleting…' : 'Delete'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
