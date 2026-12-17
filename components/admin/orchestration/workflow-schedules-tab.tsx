'use client';

/**
 * WorkflowSchedulesTab
 *
 * Tab component for managing workflow schedules.
 * Lists schedules, allows create/edit/delete, and toggle enabled state.
 */

import { useCallback, useEffect, useState } from 'react';
import { AlertCircle, CalendarClock, Loader2, Plus, Trash2 } from 'lucide-react';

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
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { SaveError } from '@/components/forms/form-error';
import { apiClient } from '@/lib/api/client';
import { isStaleSave } from '@/lib/errors/save-error';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';
import { useCommittedDialog } from '@/lib/hooks/use-committed-dialog';
import { StaleSaveNotice } from '@/components/admin/orchestration/stale-save-notice';
import { API } from '@/lib/api/endpoints';
import { SectionCard } from '@/components/admin/page-parts/section-card';

// ─── Helpers ───────────────────────────────────────────────────────────────

/** Lightweight 5-field cron check (no external dependency for the client bundle). */
const CRON_FIELD = String.raw`(\*|[0-9]{1,2}(-[0-9]{1,2})?(\/[0-9]{1,2})?(,[0-9]{1,2}(-[0-9]{1,2})?)*)`;
const CRON_RE = new RegExp(`^${Array(5).fill(CRON_FIELD).join('\\s+')}$`);

function isValidCronExpression(expr: string): boolean {
  return CRON_RE.test(expr.trim());
}

// ─── Types ──────────────────────────────────────────────────────────────────

interface Schedule {
  id: string;
  name: string;
  cronExpression: string;
  isEnabled: boolean;
  nextRunAt: string | null;
  /**
   * Stamped by the scheduler tick when it dispatches a run. Null until the
   * schedule has fired once — which is exactly what an operator checking
   * "is this thing actually running?" needs to see.
   */
  lastRunAt: string | null;
  inputTemplate: Record<string, unknown> | null;
  createdAt: string;
  /** Sent back as If-Match by the enable toggle (§122 t-899). */
  version: string;
}

export interface WorkflowSchedulesTabProps {
  workflowId: string;
}

// ─── Component ─────────────────────────────────────────────────────────────

export function WorkflowSchedulesTab({ workflowId }: WorkflowSchedulesTabProps) {
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // A toggle refused because the schedule changed since the tab loaded it.
  // Counts refusals, so each one remounts the notice and brings it into view (§124).
  const [stale, setStale] = useState(0);
  // Schedules with a toggle in flight: a second click before the list reloads
  // would carry the version from before the first, and be refused.
  const [toggling, setToggling] = useState<ReadonlySet<string>>(new Set());

  // Create dialog state
  const [showCreate, setShowCreate] = useState(false);
  const [createName, setCreateName] = useState('');
  const [createCron, setCreateCron] = useState('');
  const [createInput, setCreateInput] = useState('');
  const [createEnabled, setCreateEnabled] = useState(true);
  const [creating, setCreating] = useState(false);
  const createSave = useSaveFailure({
    fallback: 'Could not create the schedule. Try again.',
    fields: NO_SERVER_FIELDS,
  });

  // Delete dialog state
  const [deleteTarget, setDeleteTarget] = useState<Schedule | null>(null);
  const [deleting, setDeleting] = useState(false);
  const deleteSave = useSaveFailure({
    fallback: 'Could not delete the schedule. Try again.',
    fields: NO_SERVER_FIELDS,
  });

  // A row toggle refused for any reason but staleness: shown above the list (§124).
  const rowSave = useSaveFailure({
    fallback: 'Could not update the schedule. Try again.',
    fields: NO_SERVER_FIELDS,
  });

  const fetchSchedules = useCallback(async () => {
    setLoading(true);
    setError(null);
    setStale(0);
    try {
      const body = await apiClient.get<{ schedules: Schedule[] }>(
        API.ADMIN.ORCHESTRATION.workflowSchedules(workflowId)
      );
      setSchedules(body.schedules);
    } catch {
      setError('Failed to load schedules');
    } finally {
      setLoading(false);
    }
  }, [workflowId]);

  useEffect(() => {
    void fetchSchedules();
  }, [fetchSchedules]);

  const handleCreate = async () => {
    setCreating(true);
    createSave.clear();
    try {
      // Validate cron expression client-side before hitting the API
      if (!isValidCronExpression(createCron)) {
        createSave.show(
          'Invalid cron expression. Use 5-field format: minute hour day-of-month month day-of-week'
        );
        setCreating(false);
        return;
      }

      let inputTemplate: Record<string, unknown> = {};
      if (createInput.trim()) {
        try {
          const raw: unknown = JSON.parse(createInput);
          if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
            createSave.show('Input template must be a JSON object');
            setCreating(false);
            return;
          }
          inputTemplate = raw as Record<string, unknown>;
        } catch {
          createSave.show('Input template must be valid JSON');
          setCreating(false);
          return;
        }
      }

      await apiClient.post(API.ADMIN.ORCHESTRATION.workflowSchedules(workflowId), {
        body: {
          name: createName,
          cronExpression: createCron,
          inputTemplate,
          isEnabled: createEnabled,
        },
      });

      setShowCreate(false);
      setCreateName('');
      setCreateCron('');
      setCreateInput('');
      setCreateEnabled(true);
      void fetchSchedules();
    } catch (err) {
      createSave.report(err);
    } finally {
      setCreating(false);
    }
  };

  const handleToggle = async (schedule: Schedule) => {
    rowSave.clear();
    setToggling((prev) => new Set(prev).add(schedule.id));
    try {
      await apiClient.patch(API.ADMIN.ORCHESTRATION.workflowScheduleById(workflowId, schedule.id), {
        body: { isEnabled: !schedule.isEnabled },
        options: { headers: { 'If-Match': schedule.version } },
      });
      // Awaited, so the switch stays disabled until the row's new version is in.
      await fetchSchedules();
    } catch (err) {
      if (isStaleSave(err)) {
        setStale((n) => n + 1);
        return;
      }
      rowSave.report(err, `Couldn't update "${schedule.name}"`);
    } finally {
      setToggling((prev) => {
        const next = new Set(prev);
        next.delete(schedule.id);
        return next;
      });
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    deleteSave.clear();
    setDeleting(true);
    try {
      await apiClient.delete(
        API.ADMIN.ORCHESTRATION.workflowScheduleById(workflowId, deleteTarget.id)
      );
      setDeleteTarget(null);
      void fetchSchedules();
    } catch (err) {
      // The dialog stays open with the refusal inside it (§124).
      deleteSave.report(err);
    } finally {
      setDeleting(false);
    }
  };

  // Each dialog is committed while its save runs, so its failure is shown in it.
  const createDialog = useCommittedDialog({
    open: showCreate,
    pending: creating,
    onClose: () => setShowCreate(false),
    clear: createSave.clear,
  });
  const deleteDialog = useCommittedDialog({
    open: !!deleteTarget,
    pending: deleting,
    onClose: () => setDeleteTarget(null),
    clear: deleteSave.clear,
  });

  if (loading) {
    return (
      <div className="flex items-center justify-center py-8">
        <Loader2 className="text-muted-foreground h-5 w-5 animate-spin" />
      </div>
    );
  }

  return (
    <SectionCard
      title={
        <span className="inline-flex items-center gap-1.5">
          Schedules
          <FieldHelp title="Scheduled runs">
            Schedule this workflow to run automatically on a cron expression. Each schedule can have
            its own input template (JSON) that gets passed as the workflow input.
          </FieldHelp>
        </span>
      }
      action={
        <Button size="sm" onClick={() => setShowCreate(true)}>
          <Plus className="mr-1 h-4 w-4" /> New schedule
        </Button>
      }
    >
      <div className="space-y-4">
        {error && (
          <div className="bg-tone-danger text-tone-danger-foreground flex items-center gap-2 rounded-md p-3 text-sm">
            <AlertCircle className="h-4 w-4 shrink-0" />
            {error}
          </div>
        )}
        {stale > 0 && (
          <StaleSaveNotice
            key={stale}
            what="That schedule"
            onReload={() => void fetchSchedules()}
          />
        )}
        <SaveError failure={rowSave.failure} />

        {schedules.length === 0 ? (
          <div className="rounded-md border p-6 text-center text-sm">
            <CalendarClock className="text-muted-foreground mx-auto mb-2 h-8 w-8" />
            <p className="text-muted-foreground">
              No schedules yet. Create one to automate this workflow.
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {schedules.map((s) => (
              <div key={s.id} className="flex items-center justify-between rounded-md border p-3">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{s.name}</span>
                    <Badge variant="secondary" className="font-mono text-[10px]">
                      {s.cronExpression}
                    </Badge>
                    {!s.isEnabled && (
                      <Badge variant="outline" className="text-[10px]">
                        Disabled
                      </Badge>
                    )}
                  </div>
                  <div className="text-muted-foreground flex flex-wrap gap-x-3 text-xs">
                    {s.nextRunAt && <span>Next run: {new Date(s.nextRunAt).toLocaleString()}</span>}
                    <span>
                      Last run:{' '}
                      {s.lastRunAt ? new Date(s.lastRunAt).toLocaleString() : 'never run yet'}
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Switch
                    checked={s.isEnabled}
                    disabled={toggling.has(s.id)}
                    onCheckedChange={() => void handleToggle(s)}
                    aria-label={`Toggle ${s.name}`}
                  />
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => setDeleteTarget(s)}
                    title="Delete schedule"
                  >
                    <Trash2 className="text-tone-danger-foreground h-4 w-4" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Create dialog */}
        <Dialog open={showCreate} onOpenChange={createDialog.onOpenChange}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>New schedule</DialogTitle>
              <DialogDescription>Schedule this workflow to run automatically.</DialogDescription>
            </DialogHeader>
            <div className="space-y-4">
              <div className="grid gap-2">
                <Label htmlFor="schedule-name">Name</Label>
                <Input
                  id="schedule-name"
                  value={createName}
                  onChange={(e) => setCreateName(e.target.value)}
                  placeholder="e.g. Daily morning run"
                />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="schedule-cron">
                  Cron expression{' '}
                  <FieldHelp title="Cron syntax">
                    Standard 5-field cron: minute hour day-of-month month day-of-week. Example:{' '}
                    <code>0 9 * * 1-5</code> = 9 AM weekdays.
                  </FieldHelp>
                </Label>
                <Input
                  id="schedule-cron"
                  value={createCron}
                  onChange={(e) => setCreateCron(e.target.value)}
                  placeholder="0 9 * * 1-5"
                  className="font-mono"
                />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="schedule-input">Input template (JSON, optional)</Label>
                <Textarea
                  id="schedule-input"
                  value={createInput}
                  onChange={(e) => setCreateInput(e.target.value)}
                  rows={4}
                  placeholder='{"key": "value"}'
                  className="font-mono text-xs"
                />
              </div>
              <div className="flex items-center justify-between">
                <Label htmlFor="schedule-enabled">Enabled</Label>
                <Switch
                  id="schedule-enabled"
                  checked={createEnabled}
                  onCheckedChange={setCreateEnabled}
                />
              </div>
            </div>
            <SaveError failure={createSave.failure} />
            <DialogFooter>
              <Button
                variant="outline"
                onClick={() => setShowCreate(false)}
                {...createDialog.cancelProps}
              >
                Cancel
              </Button>
              <Button
                {...createDialog.actionProps({ disabled: !createName || !createCron })}
                onClick={(e) => createDialog.confirm(e, handleCreate)}
              >
                {creating ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                Create
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Delete confirmation */}
        <AlertDialog open={!!deleteTarget} onOpenChange={deleteDialog.onOpenChange}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete schedule?</AlertDialogTitle>
              <AlertDialogDescription>
                This will permanently delete the schedule &ldquo;{deleteTarget?.name}&rdquo;. This
                action cannot be undone.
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
                Delete
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </SectionCard>
  );
}
