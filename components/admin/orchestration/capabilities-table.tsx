'use client';

/**
 * CapabilitiesTable (Phase 4 Session 4.3)
 *
 * Admin list view for `AiCapability`. Mirrors `agents-table.tsx` structure
 * with four deltas:
 *
 *   1. Category filter dropdown — server-side via `?category=`.
 *   2. Execution-type badge + requires-approval badge.
 *   3. Lazy "agents using it" count per row via
 *      `GET /capabilities/:id/agents`. Failures render an em-dash.
 *   4. Per-row status Switch with optimistic PATCH revert pattern.
 *
 * No bulk select / export — capabilities bundle with agents via agent
 * export/import, so there is no standalone bundle format today.
 */

import type { AiCapabilityListItem } from '@/types/orchestration';
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  Edit,
  Eye,
  MoreHorizontal,
  Plus,
  Search,
  Shield,
  Trash2,
} from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useSharedSettingsReadOnly } from '@/components/admin/shared-settings-access';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { DeleteCapabilityDialog } from '@/components/admin/orchestration/delete-capability-dialog';
import { SaveError } from '@/components/forms/form-error';
import { apiClient } from '@/lib/api/client';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';
import { API } from '@/lib/api/endpoints';
import { parseApiResponse } from '@/lib/api/parse-response';
import { parsePaginationMeta } from '@/lib/validations/common';
import type { PaginationMeta } from '@/types/api';
import { agentCount, OtherOrgUsage } from '@/components/admin/orchestration/other-org-usage';
import { TableCard } from '@/components/admin/page-parts/table-card';

export interface CapabilitiesTableProps {
  initialCapabilities: AiCapabilityListItem[];
  initialMeta: PaginationMeta;
  availableCategories: string[];
}

type SortField = 'name' | 'category';

const ALL_CATEGORIES = '__all__';

function ExecutionTypeBadge({ type }: { type: string }) {
  const classes =
    type === 'internal'
      ? 'bg-tone-info text-tone-info-foreground border-tone-info-foreground/30'
      : type === 'api'
        ? 'bg-tone-success text-tone-success-foreground border-tone-success-foreground/30'
        : 'bg-category-2/15 text-category-2 border-category-2/30';
  return (
    <Badge variant="outline" className={classes}>
      {type}
    </Badge>
  );
}

/**
 * Effective-quarantine check. Mirrors `resolveQuarantineState` from the
 * dispatcher — a past `quarantineUntil` is treated as `active` even if the
 * stored state is still a quarantined-* value. Kept inline (not imported)
 * so this list page doesn't drag in a dispatcher dep just for a date
 * compare; the dispatcher remains the source of truth for runtime
 * dispatch decisions.
 */
function isCurrentlyQuarantined(cap: {
  quarantineState?: string | null;
  quarantineUntil?: Date | string | null;
}): false | 'quarantined-soft' | 'quarantined-hard' {
  const state = cap.quarantineState;
  if (state !== 'quarantined-soft' && state !== 'quarantined-hard') return false;
  if (cap.quarantineUntil) {
    const until =
      typeof cap.quarantineUntil === 'string'
        ? Date.parse(cap.quarantineUntil)
        : cap.quarantineUntil.getTime();
    if (!Number.isNaN(until) && until <= Date.now()) return false;
  }
  return state;
}

/** Agents using a capability in every org: this org's, listed, plus other orgs', counted (§107 t-752). */
function agentsUsing(cap: AiCapabilityListItem): number {
  return cap._agents.length + cap._otherOrgAgentCount;
}

export function CapabilitiesTable({
  initialCapabilities,
  initialMeta,
  availableCategories,
}: CapabilitiesTableProps) {
  const router = useRouter();
  const readOnly = useSharedSettingsReadOnly();
  const [capabilities, setCapabilities] = useState(initialCapabilities);
  const [meta, setMeta] = useState(initialMeta);
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState<string>(ALL_CATEGORIES);
  const [sortField, setSortField] = useState<SortField>('name');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');
  const [isLoading, setIsLoading] = useState(false);
  // Load failures only; a refused toggle goes to `listSave` above the table,
  // a refused delete to the delete dialog (§124).
  const [listError, setListError] = useState<string | null>(null);
  const listSave = useSaveFailure({
    fallback: 'Could not update the capability. Try again.',
    fields: NO_SERVER_FIELDS,
  });
  const deleteSave = useSaveFailure({
    fallback: 'Could not delete the capability. Try again.',
    fields: NO_SERVER_FIELDS,
  });
  const { clear: clearList, report: reportList } = listSave;
  const { clear: clearDelete, report: reportDelete } = deleteSave;
  const [deleteTarget, setDeleteTarget] = useState<AiCapabilityListItem | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [showOnlyQuarantined, setShowOnlyQuarantined] = useState(false);
  const searchTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // Live count of effectively-quarantined capabilities on the current page.
  // Client-side filter — quarantine is a single-digit-count operational
  // signal; no need to round-trip to the server for it.
  const quarantinedCount = capabilities.filter((c) => isCurrentlyQuarantined(c) !== false).length;
  const visibleCapabilities = showOnlyQuarantined
    ? capabilities.filter((c) => isCurrentlyQuarantined(c) !== false)
    : capabilities;

  useEffect(() => {
    return () => {
      if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    };
  }, []);

  const fetchCapabilities = useCallback(
    async (
      page = 1,
      overrides?: {
        search?: string;
        category?: string;
        sortField?: SortField;
        sortOrder?: 'asc' | 'desc';
      }
    ) => {
      setIsLoading(true);
      setListError(null);
      try {
        const searchValue = overrides?.search !== undefined ? overrides.search : search;
        const categoryValue = overrides?.category !== undefined ? overrides.category : category;

        const params = new URLSearchParams({
          page: String(page),
          limit: String(meta.limit),
        });
        if (searchValue) params.set('q', searchValue);
        if (categoryValue && categoryValue !== ALL_CATEGORIES) {
          params.set('category', categoryValue);
        }

        const res = await fetch(`${API.ADMIN.ORCHESTRATION.CAPABILITIES}?${params.toString()}`, {
          credentials: 'same-origin',
        });
        if (!res.ok) throw new Error('list failed');

        const body = await parseApiResponse<AiCapabilityListItem[]>(res);
        if (!body.success) throw new Error('list failed');

        const next = [...body.data];
        const field = overrides?.sortField ?? sortField;
        const order = overrides?.sortOrder ?? sortOrder;
        next.sort((a, b) => {
          const av = field === 'name' ? a.name.toLowerCase() : a.category.toLowerCase();
          const bv = field === 'name' ? b.name.toLowerCase() : b.category.toLowerCase();
          if (av < bv) return order === 'asc' ? -1 : 1;
          if (av > bv) return order === 'asc' ? 1 : -1;
          return 0;
        });
        setCapabilities(next);

        const parsedMeta = parsePaginationMeta(body.meta);
        if (parsedMeta) setMeta(parsedMeta);
      } catch {
        setListError('Could not load capabilities. Try refreshing the page.');
      } finally {
        setIsLoading(false);
      }
    },
    [category, meta.limit, search, sortField, sortOrder]
  );

  const handleSearch = useCallback(
    (value: string) => {
      setSearch(value);
      if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
      searchTimeoutRef.current = setTimeout(() => {
        void fetchCapabilities(1, { search: value });
      }, 300);
    },
    [fetchCapabilities]
  );

  const handleCategoryChange = useCallback(
    (value: string) => {
      setCategory(value);
      void fetchCapabilities(1, { category: value });
    },
    [fetchCapabilities]
  );

  const handleSort = useCallback(
    (field: SortField) => {
      const nextOrder: 'asc' | 'desc' =
        sortField === field ? (sortOrder === 'asc' ? 'desc' : 'asc') : 'desc';
      setSortField(field);
      setSortOrder(nextOrder);
      void fetchCapabilities(meta.page, { sortField: field, sortOrder: nextOrder });
    },
    [fetchCapabilities, meta.page, sortField, sortOrder]
  );

  const handlePage = useCallback(
    (page: number) => {
      void fetchCapabilities(page);
    },
    [fetchCapabilities]
  );

  const handleToggleStatus = useCallback(
    async (cap: AiCapabilityListItem, nextActive: boolean) => {
      clearList();
      setCapabilities((prev) =>
        prev.map((c) => (c.id === cap.id ? { ...c, isActive: nextActive } : c))
      );
      try {
        await apiClient.patch(API.ADMIN.ORCHESTRATION.capabilityById(cap.id), {
          body: { isActive: nextActive },
        });
      } catch (err) {
        setCapabilities((prev) =>
          prev.map((c) => (c.id === cap.id ? { ...c, isActive: cap.isActive } : c))
        );
        // Reported above the table, so it names the row.
        reportList(err, `Couldn't update "${cap.name}"`);
      }
    },
    [clearList, reportList]
  );

  const handleDelete = useCallback(async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setIsDeleting(true);
    clearDelete();
    try {
      await apiClient.delete(API.ADMIN.ORCHESTRATION.capabilityById(target.id));
      setDeleteTarget(null);
      void fetchCapabilities(meta.page);
    } catch (err) {
      // The dialog stays open with the failure above its buttons.
      reportDelete(err);
    } finally {
      setIsDeleting(false);
    }
  }, [deleteTarget, fetchCapabilities, meta.page, clearDelete, reportDelete]);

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
      {/* Header / toolbar */}

      {listError && (
        <div className="border-destructive/50 bg-destructive/5 text-destructive rounded-md border px-3 py-2 text-sm">
          {listError}
        </div>
      )}

      <SaveError failure={listSave.failure} />

      {/* Table */}
      <TableCard
        label="Capabilities"
        toolbar={
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-1 flex-wrap items-center gap-3">
              <div className="relative max-w-sm flex-1">
                <Search className="text-muted-foreground absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2" />
                <Input
                  placeholder="Search capabilities..."
                  value={search}
                  onChange={(e) => handleSearch(e.target.value)}
                  className="pl-9"
                />
              </div>
              <Select value={category} onValueChange={handleCategoryChange}>
                <SelectTrigger className="w-[180px]">
                  <SelectValue placeholder="Category" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_CATEGORIES}>All categories</SelectItem>
                  {availableCategories.map((c) => (
                    <SelectItem key={c} value={c}>
                      {c}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {quarantinedCount > 0 && (
                <Button
                  type="button"
                  variant={showOnlyQuarantined ? 'default' : 'outline'}
                  size="sm"
                  onClick={() => setShowOnlyQuarantined((v) => !v)}
                  className={
                    showOnlyQuarantined
                      ? 'bg-tone-warning-foreground text-tone-warning gap-1.5'
                      : 'border-tone-warning-foreground/50 bg-tone-warning text-tone-warning-foreground gap-1.5'
                  }
                  aria-pressed={showOnlyQuarantined}
                >
                  <Shield className="h-3 w-3" />
                  {quarantinedCount} quarantined
                  {showOnlyQuarantined && <span aria-hidden>×</span>}
                </Button>
              )}
            </div>
            {!readOnly && (
              <Button asChild size="sm">
                <Link href="/admin/orchestration/capabilities/new">
                  <Plus className="mr-2 h-4 w-4" />
                  New capability
                </Link>
              </Button>
            )}
          </div>
        }
        footer={
          <>
            <p className="text-muted-foreground text-sm">
              Showing {capabilities.length === 0 ? 0 : (meta.page - 1) * meta.limit + 1} to{' '}
              {Math.min(meta.page * meta.limit, meta.total)} of {meta.total} capabilities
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
                <Tip label="Sort by capability name">
                  <Button variant="ghost" className="-ml-4 h-8" onClick={() => handleSort('name')}>
                    Name
                    {renderSortIcon('name')}
                  </Button>
                </Tip>
              </TableHead>
              <TableHead>
                <Tip label="Grouping category for organising capabilities (e.g. api, search, comms)">
                  <span>Category</span>
                </Tip>
              </TableHead>
              <TableHead>
                <Tip label="How the capability runs: internal (TypeScript handler), api (HTTP POST), or webhook (fire-and-forget)">
                  <span>Type</span>
                </Tip>
              </TableHead>
              <TableHead>
                <Tip label="When set, a human must approve each call before it executes — use for high-risk actions">
                  <span>Approval</span>
                </Tip>
              </TableHead>
              <TableHead className="text-right">
                <Tip label="Maximum calls per minute across all agents — blank means no limit">
                  <span>Rate/min</span>
                </Tip>
              </TableHead>
              <TableHead className="text-right">
                <Tip label="Number of agents that have this capability attached">
                  <span>Agents</span>
                </Tip>
              </TableHead>
              <TableHead className="text-center">
                <Tip label="Whether this capability is active and available for agents to call">
                  <span>Status</span>
                </Tip>
              </TableHead>
              <TableHead className="w-10" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading && visibleCapabilities.length === 0 ? (
              <TableRow>
                <TableCell colSpan={8} className="h-24 text-center">
                  Loading…
                </TableCell>
              </TableRow>
            ) : visibleCapabilities.length === 0 ? (
              <TableRow>
                <TableCell colSpan={8} className="h-24 text-center">
                  {showOnlyQuarantined
                    ? 'No quarantined capabilities on this page.'
                    : 'No capabilities found.'}
                </TableCell>
              </TableRow>
            ) : (
              visibleCapabilities.map((cap) => (
                <TableRow key={cap.id}>
                  <TableCell className="font-medium">
                    <div className="flex items-center gap-2">
                      <Link
                        href={`/admin/orchestration/capabilities/${cap.id}`}
                        className="hover:underline"
                      >
                        {cap.name}
                      </Link>
                      {cap.isSystem && (
                        <Tip label="System capability — cannot be deleted or deactivated">
                          <Badge
                            variant="secondary"
                            className="gap-1 px-1.5 py-0 text-[10px] font-medium"
                          >
                            <Shield className="h-3 w-3" />
                            System
                          </Badge>
                        </Tip>
                      )}
                      {(() => {
                        const q = isCurrentlyQuarantined(cap);
                        if (!q) return null;
                        const label =
                          q === 'quarantined-hard' ? 'Quarantined · hard' : 'Quarantined · soft';
                        return (
                          <Tip label={cap.quarantineReason ?? 'No reason recorded'}>
                            <Badge
                              variant={q === 'quarantined-hard' ? 'destructive' : 'secondary'}
                              className={
                                q === 'quarantined-soft'
                                  ? 'border-tone-warning-foreground/50 bg-tone-warning text-tone-warning-foreground px-1.5 py-0 text-[10px] font-medium'
                                  : 'px-1.5 py-0 text-[10px] font-medium'
                              }
                            >
                              {label}
                            </Badge>
                          </Tip>
                        );
                      })()}
                    </div>
                    <div className="text-muted-foreground font-mono text-xs">{cap.slug}</div>
                  </TableCell>
                  <TableCell>
                    <Badge variant="secondary">{cap.category}</Badge>
                  </TableCell>
                  <TableCell>
                    <ExecutionTypeBadge type={cap.executionType} />
                  </TableCell>
                  <TableCell>
                    {cap.requiresApproval ? (
                      <Badge
                        variant="outline"
                        className="border-tone-warning-foreground/50 bg-tone-warning text-tone-warning-foreground"
                      >
                        Approval
                      </Badge>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{cap.rateLimit ?? '—'}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {agentsUsing(cap) === 0 ? (
                      '0'
                    ) : (
                      <Popover>
                        <PopoverTrigger asChild>
                          <button className="cursor-pointer tabular-nums hover:underline">
                            {agentsUsing(cap)} →
                          </button>
                        </PopoverTrigger>
                        <PopoverContent className="w-64 p-0" align="end">
                          <div className="border-b px-3 py-2">
                            <p className="text-sm font-medium">
                              {agentCount(agentsUsing(cap))} using{' '}
                              <span className="font-semibold">{cap.name}</span>
                            </p>
                          </div>
                          {cap._agents.length > 0 && (
                            <ul className="max-h-48 overflow-y-auto py-1">
                              {cap._agents.map((agent) => (
                                <li key={agent.id}>
                                  <Link
                                    href={`/admin/orchestration/agents/${agent.id}`}
                                    className="hover:bg-muted flex items-center gap-2 px-3 py-1.5 text-sm transition-colors"
                                  >
                                    <span className="truncate">{agent.name}</span>
                                    <span className="text-muted-foreground ml-auto shrink-0 font-mono text-xs">
                                      {agent.slug}
                                    </span>
                                  </Link>
                                </li>
                              ))}
                            </ul>
                          )}
                          <OtherOrgUsage
                            count={cap._otherOrgAgentCount}
                            afterList={cap._agents.length > 0}
                            className="px-3 py-2"
                          />
                        </PopoverContent>
                      </Popover>
                    )}
                  </TableCell>
                  <TableCell className="text-center">
                    <Switch
                      checked={cap.isActive}
                      onCheckedChange={(v) => void handleToggleStatus(cap, v)}
                      disabled={cap.isSystem || readOnly}
                      aria-label={`Toggle ${cap.name} active`}
                    />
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
                          onClick={() => router.push(`/admin/orchestration/capabilities/${cap.id}`)}
                        >
                          {readOnly ? (
                            <Eye className="mr-2 h-4 w-4" />
                          ) : (
                            <Edit className="mr-2 h-4 w-4" />
                          )}
                          {readOnly ? 'View' : 'Edit'}
                        </DropdownMenuItem>
                        {!cap.isSystem && !readOnly && (
                          <DropdownMenuItem
                            className="text-tone-danger-foreground"
                            onClick={() => setDeleteTarget(cap)}
                          >
                            <Trash2 className="mr-2 h-4 w-4" />
                            Delete
                          </DropdownMenuItem>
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

      {/* Pagination */}

      <DeleteCapabilityDialog
        target={deleteTarget}
        usedBy={deleteTarget?._agents ?? []}
        otherOrgAgentCount={deleteTarget?._otherOrgAgentCount ?? 0}
        failure={deleteSave.failure}
        clearFailure={clearDelete}
        isDeleting={isDeleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleDelete()}
      />
    </div>
  );
}
