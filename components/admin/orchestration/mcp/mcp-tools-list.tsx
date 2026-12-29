'use client';

/**
 * MCP Tools List Component
 *
 * Table of capabilities with MCP enable/disable toggle per row.
 * Allows adding capabilities as MCP tools, toggling exposure,
 * and inline editing of custom name, description, rate limit, and required scope.
 */

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Pencil } from 'lucide-react';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useSharedSettingsReadOnly } from '@/components/admin/shared-settings-access';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import { FieldHelp } from '@/components/ui/field-help';
import { Tip } from '@/components/ui/tooltip';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { SaveError } from '@/components/forms/form-error';
import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';
import { useCommittedDialog } from '@/lib/hooks/use-committed-dialog';
import { exposedToolRowSchema, type ExposedToolRow } from '@/lib/validations/mcp';
import { TableCard } from '@/components/admin/page-parts/table-card';

interface CapabilityRow {
  id: string;
  name: string;
  slug: string;
  description: string;
  category: string;
}

interface McpToolsListProps {
  initialTools: ExposedToolRow[];
  capabilities: CapabilityRow[];
}

/**
 * Tri-state hint value used by the edit form. Annotation hints are nullable
 * in the schema — null means "no opinion", which is different from false.
 */
type HintState = 'unset' | 'true' | 'false';

function hintFromBool(value: boolean | null | undefined): HintState {
  if (value === true) return 'true';
  if (value === false) return 'false';
  return 'unset';
}

function hintToBool(value: HintState): boolean | null {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

interface EditForm {
  customName: string;
  customDescription: string;
  rateLimitPerKey: string;
  requiresScope: string;
  // 2025-06-18 MCP tool annotations
  customTitle: string;
  readOnlyHint: HintState;
  destructiveHint: HintState;
  idempotentHint: HintState;
  openWorldHint: HintState;
}

export function McpToolsList({ initialTools, capabilities }: McpToolsListProps) {
  const readOnly = useSharedSettingsReadOnly();
  // English-only (#1450): the console stays English, catalogued so an app can reword the tenant.
  const tEn = useTranslations('englishOnly.orchestration.mcp');
  // The action column is dropped when read-only; spanning rows follow it.
  const columnCount = 6 + (readOnly ? 0 : 1);
  const [tools, setTools] = useState(initialTools);
  const [selectedCapabilityId, setSelectedCapabilityId] = useState<string>('');
  const [adding, setAdding] = useState(false);
  const [editingTool, setEditingTool] = useState<ExposedToolRow | null>(null);
  const [editForm, setEditForm] = useState<EditForm>({
    customName: '',
    customDescription: '',
    rateLimitPerKey: '',
    requiresScope: '',
    customTitle: '',
    readOnlyHint: 'unset',
    destructiveHint: 'unset',
    idempotentHint: 'unset',
    openWorldHint: 'unset',
  });
  const [editSaving, setEditSaving] = useState(false);
  // Add Tool and a row's toggle fail above the table (directly below Add);
  // edit and remove inside their dialogs.
  const listFailure = useSaveFailure({
    fallback: 'Could not update the tools. Try again.',
    fields: NO_SERVER_FIELDS,
  });
  const editFailure = useSaveFailure({
    fallback: 'Could not save the tool. Try again.',
    fields: NO_SERVER_FIELDS,
  });
  const [removeId, setRemoveId] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const removeFailure = useSaveFailure({
    fallback: 'Could not remove the tool. Try again.',
    fields: NO_SERVER_FIELDS,
  });

  const exposedCapabilityIds = new Set(tools.map((t) => t.capabilityId));
  const availableCapabilities = capabilities.filter((c) => !exposedCapabilityIds.has(c.id));

  async function handleToggle(tool: ExposedToolRow, isEnabled: boolean) {
    const toolId = tool.id;
    listFailure.clear();
    try {
      await apiClient.patch(API.ADMIN.ORCHESTRATION.mcpToolById(toolId), {
        body: { isEnabled },
      });
      setTools((prev) => prev.map((t) => (t.id === toolId ? { ...t, isEnabled } : t)));
    } catch (err) {
      listFailure.report(
        err,
        `Couldn't ${isEnabled ? 'enable' : 'disable'} "${tool.capability.name}"`
      );
    }
  }

  async function handleAdd() {
    if (!selectedCapabilityId) return;
    setAdding(true);
    listFailure.clear();
    try {
      const raw = await apiClient.post<unknown>(API.ADMIN.ORCHESTRATION.MCP_TOOLS, {
        body: { capabilityId: selectedCapabilityId, isEnabled: false },
      });
      const data = exposedToolRowSchema.parse(raw);
      setTools((prev) => [...prev, data]);
      setSelectedCapabilityId('');
    } catch (err) {
      listFailure.report(err);
    } finally {
      setAdding(false);
    }
  }

  async function handleRemove(toolId: string) {
    setRemoving(true);
    removeFailure.clear();
    try {
      await apiClient.delete(API.ADMIN.ORCHESTRATION.mcpToolById(toolId));
      setTools((prev) => prev.filter((t) => t.id !== toolId));
      setRemoveId(null);
    } catch (err) {
      removeFailure.report(err);
    } finally {
      setRemoving(false);
    }
  }

  function openEdit(tool: ExposedToolRow) {
    setEditingTool(tool);
    setEditForm({
      customName: tool.customName ?? '',
      customDescription: tool.customDescription ?? '',
      rateLimitPerKey: tool.rateLimitPerKey?.toString() ?? '',
      requiresScope: tool.requiresScope ?? '',
      customTitle: tool.customTitle ?? '',
      readOnlyHint: hintFromBool(tool.readOnlyHint),
      destructiveHint: hintFromBool(tool.destructiveHint),
      idempotentHint: hintFromBool(tool.idempotentHint),
      openWorldHint: hintFromBool(tool.openWorldHint),
    });
  }

  async function handleEditSave() {
    if (!editingTool) return;
    setEditSaving(true);
    editFailure.clear();
    try {
      const body: Record<string, unknown> = {};
      const name = editForm.customName.trim();
      const desc = editForm.customDescription.trim();
      const rate = editForm.rateLimitPerKey.trim();
      const scope = editForm.requiresScope.trim();

      const customTitle = editForm.customTitle.trim();
      const readOnlyHint = hintToBool(editForm.readOnlyHint);
      const destructiveHint = hintToBool(editForm.destructiveHint);
      const idempotentHint = hintToBool(editForm.idempotentHint);
      const openWorldHint = hintToBool(editForm.openWorldHint);

      body.customName = name || null;
      body.customDescription = desc || null;
      body.rateLimitPerKey = rate ? parseInt(rate, 10) : null;
      body.requiresScope = scope || null;
      body.customTitle = customTitle || null;
      body.readOnlyHint = readOnlyHint;
      body.destructiveHint = destructiveHint;
      body.idempotentHint = idempotentHint;
      body.openWorldHint = openWorldHint;

      await apiClient.patch(API.ADMIN.ORCHESTRATION.mcpToolById(editingTool.id), { body });
      setTools((prev) =>
        prev.map((t) =>
          t.id === editingTool.id
            ? {
                ...t,
                customName: name || null,
                customDescription: desc || null,
                rateLimitPerKey: rate ? parseInt(rate, 10) : null,
                requiresScope: scope || null,
                customTitle: customTitle || null,
                readOnlyHint,
                destructiveHint,
                idempotentHint,
                openWorldHint,
              }
            : t
        )
      );
      setEditingTool(null);
    } catch (err) {
      editFailure.report(err);
    } finally {
      setEditSaving(false);
    }
  }

  // Each dialog is committed while its save runs, so its failure is shown in
  // it; each failure is cleared as its dialog opens.
  const editDialog = useCommittedDialog({
    open: editingTool !== null,
    pending: editSaving,
    onClose: () => setEditingTool(null),
    clear: editFailure.clear,
  });
  // One remove dialog is open at a time (each row's trigger sets its id).
  const removeDialog = useCommittedDialog({
    open: removeId !== null,
    pending: removing,
    onClose: () => setRemoveId(null),
    clear: removeFailure.clear,
  });

  return (
    <div className="space-y-4">
      {/* Edit Tool Dialog */}
      <Dialog open={editingTool !== null} onOpenChange={editDialog.onOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit Tool: {editingTool?.capability.name}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div>
              <Label htmlFor="edit-custom-name">
                Custom Name
                <FieldHelp title="Custom Tool Name">
                  Override the capability name shown to MCP clients. Must be lowercase with
                  underscores (e.g. <code className="text-xs">search_knowledge</code>). Leave blank
                  to use the default capability slug.
                </FieldHelp>
              </Label>
              <Input
                id="edit-custom-name"
                value={editForm.customName}
                onChange={(e) => setEditForm((f) => ({ ...f, customName: e.target.value }))}
                placeholder={editingTool?.capability.slug ?? ''}
              />
            </div>
            <div>
              <Label htmlFor="edit-custom-desc">
                Custom Description
                <FieldHelp title="Custom Description">
                  Override the tool description shown to MCP clients. Clients use this to decide
                  when to call the tool. Leave blank to use the default capability description.
                </FieldHelp>
              </Label>
              <Textarea
                id="edit-custom-desc"
                value={editForm.customDescription}
                onChange={(e) => setEditForm((f) => ({ ...f, customDescription: e.target.value }))}
                placeholder={editingTool?.capability.description ?? ''}
                rows={3}
              />
            </div>
            <div>
              <Label htmlFor="edit-rate-limit">
                Rate Limit Per Key
                <FieldHelp title="Per-Tool Rate Limit">
                  The most calls a minute each API key may make to this tool. Leave blank for no
                  limit of its own. Either way, the key&apos;s own limit still applies across
                  everything it calls.
                </FieldHelp>
              </Label>
              <Input
                id="edit-rate-limit"
                type="number"
                min={1}
                max={10000}
                value={editForm.rateLimitPerKey}
                onChange={(e) => setEditForm((f) => ({ ...f, rateLimitPerKey: e.target.value }))}
                placeholder="none"
              />
            </div>
            <div>
              <Label htmlFor="edit-requires-scope">
                Required Scope
                <FieldHelp title="Required Scope">
                  A scope the API key must hold for this tool, beyond the standard{' '}
                  <code className="text-xs">tools:list</code> and{' '}
                  <code className="text-xs">tools:execute</code>. A key without it cannot see or
                  call the tool. Pick any name (e.g. <code className="text-xs">billing:write</code>)
                  and give it to keys on the API Keys page. With several server processes, a change
                  here reaches all of them within five minutes.
                </FieldHelp>
              </Label>
              <Input
                id="edit-requires-scope"
                value={editForm.requiresScope}
                onChange={(e) => setEditForm((f) => ({ ...f, requiresScope: e.target.value }))}
                placeholder="none"
              />
            </div>

            {/* Tool annotations (MCP 2025-06-18) */}
            <div className="space-y-3 border-t pt-4">
              <div>
                <h4 className="text-foreground text-sm font-medium">
                  Annotations
                  <FieldHelp title="Tool Annotations">
                    Advisory hints that MCP clients use to inform UX — e.g. surfacing a warning
                    before calling a destructive tool, or grouping idempotent tools so the model can
                    retry safely. <strong>Hints are not enforced</strong> by the server or by
                    compliant clients; every tool should still be treated as untrusted regardless of
                    the hints set here. Leave a hint unset when you genuinely have no opinion.
                  </FieldHelp>
                </h4>
                <p className="text-muted-foreground mt-1 text-xs">
                  Each hint is tri-state: <em>unset</em> (no opinion), <em>true</em>, or{' '}
                  <em>false</em>.
                </p>
              </div>

              <div>
                <Label htmlFor="edit-custom-title">
                  Custom Title
                  <FieldHelp title="Custom Title">
                    A human-readable label shown by clients in place of the technical tool name.
                    Falls back to the capability name when blank.
                  </FieldHelp>
                </Label>
                <Input
                  id="edit-custom-title"
                  value={editForm.customTitle}
                  onChange={(e) => setEditForm((f) => ({ ...f, customTitle: e.target.value }))}
                  placeholder={editingTool?.capability.name ?? ''}
                />
              </div>

              {(
                [
                  {
                    key: 'readOnlyHint' as const,
                    label: 'Read-only',
                    help: 'true = does not modify state.',
                  },
                  {
                    key: 'destructiveHint' as const,
                    label: 'Destructive',
                    help: 'true = may perform destructive updates (only meaningful when read-only is false).',
                  },
                  {
                    key: 'idempotentHint' as const,
                    label: 'Idempotent',
                    help: 'true = calling repeatedly with the same args has the same effect as calling once. Overrides the capability default in MCP context.',
                  },
                  {
                    key: 'openWorldHint' as const,
                    label: 'Open-world',
                    help: 'true = interacts with an open-ended external system (e.g. web search, third-party API) rather than a closed local data set.',
                  },
                ] as const
              ).map(({ key, label, help }) => (
                <div key={key} className="flex items-center gap-3 text-sm">
                  <span className="w-28">{label}</span>
                  <Select
                    value={editForm[key]}
                    onValueChange={(v: HintState) => setEditForm((f) => ({ ...f, [key]: v }))}
                  >
                    <SelectTrigger className="w-32" data-testid={`hint-${key}`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="unset">unset</SelectItem>
                      <SelectItem value="true">true</SelectItem>
                      <SelectItem value="false">false</SelectItem>
                    </SelectContent>
                  </Select>
                  <span className="text-muted-foreground text-xs">{help}</span>
                </div>
              ))}
            </div>
          </div>
          <SaveError failure={editFailure.failure} />
          <DialogFooter>
            <Button
              {...editDialog.actionProps()}
              onClick={(e) => editDialog.confirm(e, handleEditSave)}
            >
              {editSaving ? 'Saving...' : 'Save Changes'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Add capability */}

      <SaveError failure={listFailure.failure} />

      {/* Table */}
      <TableCard
        label="Exposed tools"
        toolbar={
          availableCapabilities.length > 0 && !readOnly ? (
            <div className="flex items-center gap-3">
              <Select value={selectedCapabilityId} onValueChange={setSelectedCapabilityId}>
                <SelectTrigger className="w-80">
                  <SelectValue placeholder="Select a capability to expose..." />
                </SelectTrigger>
                <SelectContent>
                  {availableCapabilities.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.name} ({c.slug})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                onClick={() => void handleAdd()}
                disabled={!selectedCapabilityId || adding}
                size="sm"
              >
                Add Tool
              </Button>
            </div>
          ) : undefined
        }
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>
                <Tip label="The orchestration capability this tool exposes to MCP clients">
                  <span>Capability</span>
                </Tip>
              </TableHead>
              <TableHead>
                <Tip label="URL-safe identifier used in MCP tool calls">
                  <span>Slug</span>
                </Tip>
              </TableHead>
              <TableHead>
                <Tip label="Capability category (e.g. data, communication, analysis)">
                  <span>Category</span>
                </Tip>
              </TableHead>
              <TableHead>
                <Tip label="Override the default capability name shown to MCP clients">
                  <span>Custom Name</span>
                </Tip>
              </TableHead>
              <TableHead>
                <Tip label="Max calls per minute per API key — blank uses the global rate limit">
                  <span>Rate Limit</span>
                </Tip>
              </TableHead>
              <TableHead>
                <Tip label="Toggle whether MCP clients can discover and call this tool">
                  <span>Enabled</span>
                </Tip>
              </TableHead>
              {!readOnly && <TableHead className="w-[120px]" />}
            </TableRow>
          </TableHeader>
          <TableBody>
            {tools.length === 0 ? (
              <TableRow>
                <TableCell colSpan={columnCount} className="py-8 text-center">
                  <p className="text-muted-foreground mb-1">No tools exposed yet.</p>
                  <p className="text-muted-foreground text-xs">
                    {readOnly
                      ? tEn('toolsReadOnly')
                      : availableCapabilities.length > 0
                        ? 'Select a capability from the dropdown above and click "Add Tool" to expose it to MCP clients. Tools are disabled by default — toggle them on when ready.'
                        : 'Create capabilities in the Capabilities section first, then return here to expose them to MCP clients.'}
                  </p>
                </TableCell>
              </TableRow>
            ) : (
              tools.map((tool) => (
                <TableRow key={tool.id}>
                  <TableCell className="font-medium">{tool.capability.name}</TableCell>
                  <TableCell>
                    <code className="text-xs">{tool.capability.slug}</code>
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline">{tool.capability.category}</Badge>
                  </TableCell>
                  <TableCell>
                    {tool.customName ? (
                      <code className="text-xs">{tool.customName}</code>
                    ) : (
                      <span className="text-muted-foreground text-xs">—</span>
                    )}
                  </TableCell>
                  <TableCell>
                    {tool.rateLimitPerKey ? (
                      <span className="text-xs">{tool.rateLimitPerKey}/min</span>
                    ) : (
                      <span className="text-muted-foreground text-xs">none</span>
                    )}
                  </TableCell>
                  <TableCell>
                    <Switch
                      checked={tool.isEnabled}
                      onCheckedChange={(checked) => void handleToggle(tool, checked)}
                      disabled={readOnly}
                      aria-label={`Enable ${tool.capability.name}`}
                    />
                  </TableCell>
                  {!readOnly && (
                    <TableCell>
                      <div className="flex gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => openEdit(tool)}
                          className="text-xs"
                          aria-label={`Edit ${tool.capability.name}`}
                        >
                          <Pencil className="mr-1 h-3 w-3" />
                          Edit
                        </Button>
                        <AlertDialog
                          open={removeId === tool.id}
                          onOpenChange={removeDialog.onOpenChange}
                        >
                          <AlertDialogTrigger asChild>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="text-destructive text-xs"
                              onClick={() => setRemoveId(tool.id)}
                            >
                              Remove
                            </Button>
                          </AlertDialogTrigger>
                          <AlertDialogContent>
                            <AlertDialogHeader>
                              <AlertDialogTitle>Remove tool?</AlertDialogTitle>
                              <AlertDialogDescription>
                                This will remove the tool from MCP. Connected clients will no longer
                                be able to call it.
                              </AlertDialogDescription>
                            </AlertDialogHeader>
                            <SaveError failure={removeFailure.failure} />
                            <AlertDialogFooter>
                              <AlertDialogCancel {...removeDialog.cancelProps}>
                                Cancel
                              </AlertDialogCancel>
                              {/* Closes only on success, so a failure stays readable here. */}
                              <AlertDialogAction
                                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                                {...removeDialog.actionProps()}
                                onClick={(e) =>
                                  removeDialog.confirm(e, () => handleRemove(tool.id))
                                }
                              >
                                Remove
                              </AlertDialogAction>
                            </AlertDialogFooter>
                          </AlertDialogContent>
                        </AlertDialog>
                      </div>
                    </TableCell>
                  )}
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </TableCard>
    </div>
  );
}
