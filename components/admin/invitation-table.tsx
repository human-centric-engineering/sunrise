'use client';

/**
 * Invitation Table Component
 *
 * Data table for managing pending user invitations with search, sorting,
 * pagination, and actions (resend, delete).
 */

import { useState, useCallback, useRef, useEffect } from 'react';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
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
import {
  Search,
  MoreHorizontal,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  Trash2,
  Clock,
} from 'lucide-react';
import type { InvitationListItem } from '@/types';
import type { PaginationMeta } from '@/types/api';
import { parsePaginationMeta } from '@/lib/validations/common';
import { apiClient } from '@/lib/api/client';
import { parseApiResponse } from '@/lib/api/parse-response';
import { API } from '@/lib/api/endpoints';
import { ClientDate } from '@/components/ui/client-date';
import { SaveError } from '@/components/forms/form-error';
import { TableCard } from '@/components/admin/page-parts/table-card';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';
import { useCommittedDialog } from '@/lib/hooks/use-committed-dialog';
import { getRoleBadgeVariant } from '@/lib/utils/initials';
import { DEFAULT_USER_ROLE } from '@/lib/auth/roles';

interface InvitationTableProps {
  initialInvitations: InvitationListItem[];
  initialMeta: PaginationMeta;
  initialSearch?: string;
  initialSortBy?: 'name' | 'email' | 'invitedAt' | 'expiresAt';
  initialSortOrder?: 'asc' | 'desc';
}

/**
 * Check if expiration is within 24 hours
 */
function isExpiringSoon(expiresAt: Date): boolean {
  const now = new Date();
  const twentyFourHoursFromNow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  return expiresAt <= twentyFourHoursFromNow;
}

/**
 * A row's identity: an address holds one pending invitation per org (#1199),
 * so the email alone does not name a row.
 */
function rowKey(invitation: Pick<InvitationListItem, 'email' | 'orgId'>): string {
  return `${invitation.email}:${invitation.orgId ?? ''}`;
}

export function InvitationTable({
  initialInvitations,
  initialMeta,
  initialSearch = '',
  initialSortBy = 'invitedAt',
  initialSortOrder = 'desc',
}: InvitationTableProps) {
  const [invitations, setInvitations] = useState(initialInvitations);
  const [meta, setMeta] = useState(initialMeta);
  const [search, setSearch] = useState(initialSearch);
  const [sortBy, setSortBy] = useState<'name' | 'email' | 'invitedAt' | 'expiresAt'>(initialSortBy);
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>(initialSortOrder);
  const [isLoading, setIsLoading] = useState(false);
  // The row to delete. An address can hold one invitation per org (#1199),
  // so the row is (email, org), and only that org's invitation is deleted.
  const [deleteTarget, setDeleteTarget] = useState<{
    email: string;
    orgId: string | null;
  } | null>(null);
  const deleteEmail = deleteTarget?.email ?? null;
  const [isDeleting, setIsDeleting] = useState(false);
  const [resendingEmail, setResendingEmail] = useState<string | null>(null);
  const [resendSuccess, setResendSuccess] = useState<string | null>(null);
  // Row actions (resend) report above the table; the delete dialog has its own.
  const listSave = useSaveFailure({
    fallback: 'Could not resend the invitation. Try again.',
    fields: NO_SERVER_FIELDS,
  });
  const deleteSave = useSaveFailure({
    fallback: 'Could not delete the invitation. Try again.',
    fields: NO_SERVER_FIELDS,
  });
  const { clear: clearList, report: reportList } = listSave;
  const { clear: clearDelete, report: reportDelete } = deleteSave;
  const searchTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const resendSuccessTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // Clean up timeouts on unmount
  useEffect(() => {
    return () => {
      if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
      if (resendSuccessTimeoutRef.current) clearTimeout(resendSuccessTimeoutRef.current);
    };
  }, []);

  /**
   * Fetch invitations with current filters
   */
  const fetchInvitations = useCallback(
    async (
      page = 1,
      overrides?: {
        search?: string;
        sortBy?: 'name' | 'email' | 'invitedAt' | 'expiresAt';
        sortOrder?: 'asc' | 'desc';
      }
    ) => {
      setIsLoading(true);
      try {
        interface InvitationListResponse {
          email: string;
          name: string;
          role: string;
          invitedBy: string;
          invitedByName: string | null;
          invitedAt: string;
          expiresAt: string;
        }

        // Build URL with params
        const searchValue = overrides?.search !== undefined ? overrides.search : search;
        const sortByValue = overrides?.sortBy !== undefined ? overrides.sortBy : sortBy;
        const sortOrderValue = overrides?.sortOrder !== undefined ? overrides.sortOrder : sortOrder;
        const params = new URLSearchParams({
          page: String(page),
          limit: String(meta.limit),
          sortBy: sortByValue,
          sortOrder: sortOrderValue,
        });
        if (searchValue) params.set('search', searchValue);

        const res = await fetch(`${API.ADMIN.INVITATIONS}?${params.toString()}`, {
          credentials: 'same-origin',
        });

        if (!res.ok) {
          throw new Error('Failed to fetch invitations');
        }

        const response = await parseApiResponse<InvitationListResponse[]>(res);

        if (!response.success) {
          throw new Error('Failed to fetch invitations');
        }

        // Convert string dates to Date objects
        const invitationsWithDates: InvitationListItem[] = response.data.map((inv) => ({
          ...inv,
          invitedAt: new Date(inv.invitedAt),
          expiresAt: new Date(inv.expiresAt),
        }));

        setInvitations(invitationsWithDates);
        const parsedMeta = parsePaginationMeta(response.meta);
        if (parsedMeta) {
          setMeta(parsedMeta);
        }
      } catch {
        // Error is silently caught — Batch 6 will add proper error state UI
      } finally {
        setIsLoading(false);
      }
    },
    [meta.limit, search, sortBy, sortOrder]
  );

  /**
   * Handle search input with debouncing
   */
  const handleSearch = useCallback(
    (value: string) => {
      setSearch(value);

      // Clear previous timeout to debounce
      if (searchTimeoutRef.current) {
        clearTimeout(searchTimeoutRef.current);
      }

      // Set new timeout
      searchTimeoutRef.current = setTimeout(() => {
        void fetchInvitations(1, { search: value });
      }, 300);
    },
    [fetchInvitations]
  );

  /**
   * Handle sorting
   */
  const handleSort = useCallback(
    (column: 'name' | 'email' | 'invitedAt' | 'expiresAt') => {
      const newSortBy = column;
      const newSortOrder = sortBy === column ? (sortOrder === 'asc' ? 'desc' : 'asc') : 'desc';

      setSortBy(newSortBy);
      setSortOrder(newSortOrder);

      void fetchInvitations(1, { sortBy: newSortBy, sortOrder: newSortOrder });
    },
    [sortBy, sortOrder, fetchInvitations]
  );

  /**
   * Handle pagination
   */
  const handlePageChange = useCallback(
    (page: number) => {
      void fetchInvitations(page);
    },
    [fetchInvitations]
  );

  /**
   * Handle invitation deletion
   */
  const handleDelete = useCallback(async () => {
    if (!deleteTarget) return;

    setIsDeleting(true);
    clearDelete();
    try {
      await apiClient.delete(API.ADMIN.invitationByEmail(deleteTarget.email, deleteTarget.orgId));
      setDeleteTarget(null);
      void fetchInvitations(meta.page);
    } catch (error) {
      // The dialog stays open with the failure above its buttons.
      reportDelete(error);
    } finally {
      setIsDeleting(false);
    }
  }, [deleteTarget, fetchInvitations, meta.page, clearDelete, reportDelete]);

  // Committed while the delete runs; a failure from one row never shows on the next.
  const deleteDialog = useCommittedDialog({
    open: !!deleteEmail,
    pending: isDeleting,
    onClose: () => setDeleteTarget(null),
    clear: clearDelete,
  });

  /**
   * Handle resend invitation
   */
  const handleResend = useCallback(
    async (invitation: InvitationListItem) => {
      setResendingEmail(rowKey(invitation));
      setResendSuccess(null);
      clearList();
      try {
        // Use the existing invite API with resend=true
        await apiClient.post(`${API.USERS.INVITE}?resend=true`, {
          body: {
            name: invitation.name,
            email: invitation.email,
            role: invitation.role,
            // Which org's invitation this row is (#1199): without it the
            // route cannot tell it from the address's others.
            ...(invitation.orgId
              ? {
                  orgId: invitation.orgId,
                  ...(invitation.orgRole ? { orgRole: invitation.orgRole } : {}),
                }
              : {}),
          },
        });
        setResendSuccess(invitation.email);
        // Clear success message after 3 seconds
        resendSuccessTimeoutRef.current = setTimeout(() => setResendSuccess(null), 3000);
        // Refresh the list to get updated expiration
        void fetchInvitations(meta.page);
      } catch (err) {
        reportList(err, `Couldn't resend the invitation to "${invitation.email}"`);
      } finally {
        setResendingEmail(null);
      }
    },
    [fetchInvitations, meta.page, clearList, reportList]
  );

  /**
   * Render sort icon
   */
  const renderSortIcon = (column: string) => {
    if (sortBy !== column) {
      return <ArrowUpDown className="ml-2 h-4 w-4" />;
    }
    return sortOrder === 'asc' ? (
      <ArrowUp className="ml-2 h-4 w-4" />
    ) : (
      <ArrowDown className="ml-2 h-4 w-4" />
    );
  };

  return (
    <div className="space-y-4">
      {/* Success message */}
      {resendSuccess && (
        <div className="border-tone-success-foreground/20 bg-tone-success text-tone-success-foreground rounded-md border p-3 text-sm">
          Invitation resent successfully to {resendSuccess}
        </div>
      )}

      <SaveError failure={listSave.failure} />

      <TableCard
        label="Pending invitations"
        toolbar={
          <div className="flex items-center justify-between gap-4">
            <div className="relative max-w-sm flex-1">
              <Search className="text-muted-foreground absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2" />
              <Input
                placeholder="Search invitations..."
                value={search}
                onChange={(e) => handleSearch(e.target.value)}
                className="pl-9"
              />
            </div>
          </div>
        }
        footer={
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <p className="text-muted-foreground text-sm">
              {meta.total === 0 ? (
                'No invitations'
              ) : (
                <>
                  Showing {(meta.page - 1) * meta.limit + 1} to{' '}
                  {Math.min(meta.page * meta.limit, meta.total)} of {meta.total} invitations
                </>
              )}
            </p>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => handlePageChange(meta.page - 1)}
                disabled={meta.page <= 1 || isLoading}
              >
                <ChevronLeft className="h-4 w-4" />
                Previous
              </Button>
              <span className="text-sm">
                Page {meta.page} of {meta.totalPages || 1}
              </span>
              <Button
                variant="outline"
                size="sm"
                onClick={() => handlePageChange(meta.page + 1)}
                disabled={meta.page >= (meta.totalPages || 1) || isLoading}
              >
                Next
                <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          </div>
        }
      >
        <Table className="table-fixed">
          <TableHeader>
            <TableRow>
              <TableHead className="w-[18%]">
                <Button
                  variant="ghost"
                  className="data-[state=open]:bg-accent -ml-4 h-8"
                  onClick={() => handleSort('name')}
                >
                  Name
                  {renderSortIcon('name')}
                </Button>
              </TableHead>
              <TableHead className="w-[22%]">
                <Button
                  variant="ghost"
                  className="data-[state=open]:bg-accent -ml-4 h-8"
                  onClick={() => handleSort('email')}
                >
                  Email
                  {renderSortIcon('email')}
                </Button>
              </TableHead>
              <TableHead className="w-20 text-center">Role</TableHead>
              <TableHead className="w-[15%]">Invited By</TableHead>
              <TableHead className="w-24">
                <Button
                  variant="ghost"
                  className="data-[state=open]:bg-accent -ml-4 h-8"
                  onClick={() => handleSort('invitedAt')}
                >
                  Invited
                  {renderSortIcon('invitedAt')}
                </Button>
              </TableHead>
              <TableHead className="w-28">
                <Button
                  variant="ghost"
                  className="data-[state=open]:bg-accent -ml-4 h-8"
                  onClick={() => handleSort('expiresAt')}
                >
                  Expires
                  {renderSortIcon('expiresAt')}
                </Button>
              </TableHead>
              <TableHead className="w-12 text-center">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading && invitations.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="h-24 text-center">
                  Loading...
                </TableCell>
              </TableRow>
            ) : invitations.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="h-24 text-center">
                  No pending invitations.
                </TableCell>
              </TableRow>
            ) : (
              invitations.map((invitation) => (
                <TableRow key={rowKey(invitation)}>
                  <TableCell className="truncate font-medium">{invitation.name}</TableCell>
                  <TableCell className="text-muted-foreground truncate">
                    {invitation.email}
                  </TableCell>
                  <TableCell className="text-center">
                    <Badge variant={getRoleBadgeVariant(invitation.role)}>
                      {invitation.role || DEFAULT_USER_ROLE}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-muted-foreground truncate">
                    {invitation.invitedByName || 'Unknown'}
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    <ClientDate date={invitation.invitedAt} />
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-1">
                      <ClientDate
                        date={invitation.expiresAt}
                        className={
                          isExpiringSoon(invitation.expiresAt)
                            ? 'text-tone-warning-foreground'
                            : 'text-muted-foreground'
                        }
                      />
                      {isExpiringSoon(invitation.expiresAt) && (
                        <Badge
                          variant="outline"
                          className="border-tone-warning-foreground/40 text-tone-warning-foreground ml-1"
                        >
                          <Clock className="mr-1 h-3 w-3" />
                          Soon
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="text-center">
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" className="h-8 w-8 p-0">
                          <span className="sr-only">Open menu</span>
                          <MoreHorizontal className="h-4 w-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuLabel>Actions</DropdownMenuLabel>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          onClick={() => void handleResend(invitation)}
                          disabled={resendingEmail === rowKey(invitation)}
                        >
                          <RefreshCw
                            className={`mr-2 h-4 w-4 ${resendingEmail === rowKey(invitation) ? 'animate-spin' : ''}`}
                          />
                          {resendingEmail === rowKey(invitation) ? 'Resending...' : 'Resend'}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          className="text-tone-danger-foreground"
                          onClick={() =>
                            setDeleteTarget({
                              email: invitation.email,
                              orgId: invitation.orgId ?? null,
                            })
                          }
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

      {/* Delete Confirmation Dialog */}
      <AlertDialog open={!!deleteEmail} onOpenChange={deleteDialog.onOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Invitation</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete the invitation for <strong>{deleteEmail}</strong>?
              This action cannot be undone. The user will no longer be able to accept this
              invitation.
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
