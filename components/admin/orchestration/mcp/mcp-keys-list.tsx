'use client';

/**
 * MCP API Keys List Component
 *
 * CRUD for MCP API keys with one-time plaintext display on creation,
 * key rotation, expiry, and per-key rate limit override.
 */

import { useState } from 'react';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DialogFooter,
} from '@/components/ui/dialog';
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
import { FieldHelp } from '@/components/ui/field-help';
import { Tip } from '@/components/ui/tooltip';
import { SaveError } from '@/components/forms/form-error';
import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { logger } from '@/lib/logging';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';
import { useCommittedDialog } from '@/lib/hooks/use-committed-dialog';
import {
  KeyScopeFields,
  draftOfScopes,
  scopesOfDraft,
  type KeyScopeDraft,
} from '@/components/admin/orchestration/mcp/key-scope-fields';
import { McpScope } from '@/types/mcp';
import { apiKeyRowSchema, type ApiKeyRow } from '@/lib/validations/mcp';
import { z } from 'zod';
import { TableCard } from '@/components/admin/page-parts/table-card';

interface McpKeysListProps {
  initialKeys: ApiKeyRow[];
  /** Whether the viewer administers the platform: only they may give a key a custom scope. */
  canSetCustomScopes?: boolean;
}

/** What a save of a key's scopes answers with, as its row needs it. */
const savedScopesSchema = apiKeyRowSchema.pick({ scopes: true, version: true });

/** What a new key starts with: enough to use the server's tools. */
const DEFAULT_SCOPES = draftOfScopes([McpScope.TOOLS_LIST, McpScope.TOOLS_EXECUTE]);

export function McpKeysList({ initialKeys, canSetCustomScopes = false }: McpKeysListProps) {
  const [keys, setKeys] = useState(initialKeys);
  const [creating, setCreating] = useState(false);
  const [newKeyName, setNewKeyName] = useState('');
  const [newKeyScopes, setNewKeyScopes] = useState<KeyScopeDraft>(DEFAULT_SCOPES);
  const [newKeyExpiry, setNewKeyExpiry] = useState('');
  const [newKeyRateLimit, setNewKeyRateLimit] = useState('');
  const [showPlaintext, setShowPlaintext] = useState<string | null>(null);
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [rotatingId, setRotatingId] = useState<string | null>(null);
  const [rotatedPlaintext, setRotatedPlaintext] = useState<{
    keyId: string;
    plaintext: string;
  } | null>(null);
  // Create, edit and revoke fail inside their dialogs; a row's Rotate above the table.
  const createFailure = useSaveFailure({
    fallback: 'Could not create the API key. Try again.',
    fields: NO_SERVER_FIELDS,
  });
  const [revokeId, setRevokeId] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);
  const revokeFailure = useSaveFailure({
    fallback: 'Could not revoke the key. Try again.',
    fields: NO_SERVER_FIELDS,
  });
  const [editingKey, setEditingKey] = useState<ApiKeyRow | null>(null);
  const [editScopes, setEditScopes] = useState<KeyScopeDraft>(DEFAULT_SCOPES);
  const [savingScopes, setSavingScopes] = useState(false);
  const scopesFailure = useSaveFailure({
    fallback: 'Could not save the scopes. Try again.',
    fields: NO_SERVER_FIELDS,
  });
  const listFailure = useSaveFailure({
    fallback: 'Could not rotate the key. Try again.',
    fields: NO_SERVER_FIELDS,
  });

  /**
   * Re-reads the list after a save. The save already happened, so a failed
   * read is logged rather than reported as the save failing: the new key's
   * plaintext is on screen by then.
   */
  async function refreshKeys() {
    try {
      const rawList = await apiClient.get<unknown>(API.ADMIN.ORCHESTRATION.MCP_KEYS, {
        params: { page: 1, limit: 50 },
      });
      setKeys(z.array(apiKeyRowSchema).parse(rawList));
    } catch (err) {
      logger.error('mcp-keys-list: refresh after a save failed', err);
    }
  }

  async function handleCreate() {
    const scopes = scopesOfDraft(newKeyScopes);
    if (!newKeyName.trim() || scopes.length === 0) return;
    setCreating(true);
    createFailure.clear();
    try {
      const body: Record<string, unknown> = {
        name: newKeyName.trim(),
        scopes,
      };
      if (newKeyExpiry) body.expiresAt = newKeyExpiry;
      if (newKeyRateLimit) body.rateLimitOverride = parseInt(newKeyRateLimit, 10);

      const data = await apiClient.post<{ plaintext: string }>(API.ADMIN.ORCHESTRATION.MCP_KEYS, {
        body,
      });
      setShowPlaintext(data.plaintext);
      setNewKeyName('');
      setNewKeyScopes(DEFAULT_SCOPES);
      setNewKeyExpiry('');
      setNewKeyRateLimit('');
    } catch (err) {
      // A refused rate limit (§111 t-811) says what the limit is; it shows.
      createFailure.report(err);
      return;
    } finally {
      setCreating(false);
    }
    // Full row data for the new key.
    await refreshKeys();
  }

  async function handleSaveScopes() {
    if (!editingKey) return;
    const { id, version } = editingKey;
    const scopes = scopesOfDraft(editScopes);
    setSavingScopes(true);
    scopesFailure.clear();
    try {
      const saved = savedScopesSchema.parse(
        await apiClient.patch(API.ADMIN.ORCHESTRATION.mcpKeyById(id), {
          body: { scopes },
          options: { headers: { 'If-Match': version } },
        })
      );
      setKeys((prev) => prev.map((k) => (k.id === id ? { ...k, ...saved } : k)));
      setEditingKey(null);
    } catch (err) {
      scopesFailure.report(err);
    } finally {
      setSavingScopes(false);
    }
  }

  async function handleRevoke(keyId: string) {
    setRevoking(true);
    revokeFailure.clear();
    try {
      await apiClient.patch(API.ADMIN.ORCHESTRATION.mcpKeyById(keyId), {
        body: { isActive: false },
      });
      setKeys((prev) => prev.map((k) => (k.id === keyId ? { ...k, isActive: false } : k)));
      setRevokeId(null);
    } catch (err) {
      revokeFailure.report(err);
    } finally {
      setRevoking(false);
    }
  }

  async function handleRotate(key: ApiKeyRow) {
    const keyId = key.id;
    setRotatingId(keyId);
    listFailure.clear();
    try {
      const data = await apiClient.post<{ plaintextKey: string }>(
        API.ADMIN.ORCHESTRATION.mcpKeyRotate(keyId)
      );
      setRotatedPlaintext({ keyId, plaintext: data.plaintextKey });
    } catch (err) {
      listFailure.report(err, `Couldn't rotate "${key.name}"`);
      return;
    } finally {
      setRotatingId(null);
    }
    // The rotated key's new prefix.
    await refreshKeys();
  }

  function isExpired(expiresAt: string | null): boolean {
    if (!expiresAt) return false;
    return new Date(expiresAt) < new Date();
  }

  // Each dialog is committed while its save runs, so its failure is shown in
  // it; each failure is cleared as its dialog opens.
  const createDialog = useCommittedDialog({
    open: createDialogOpen,
    pending: creating,
    onOpen: () => setCreateDialogOpen(true),
    onClose: () => {
      setCreateDialogOpen(false);
      setShowPlaintext(null);
    },
    clear: createFailure.clear,
  });
  const scopesDialog = useCommittedDialog({
    open: editingKey !== null,
    pending: savingScopes,
    onClose: () => setEditingKey(null),
    clear: scopesFailure.clear,
  });
  // One revoke dialog is open at a time (each row's trigger sets its id).
  const revokeDialog = useCommittedDialog({
    open: revokeId !== null,
    pending: revoking,
    onClose: () => setRevokeId(null),
    clear: revokeFailure.clear,
  });

  return (
    <div className="space-y-4">
      {/* Rotated key plaintext dialog */}
      <Dialog
        open={rotatedPlaintext !== null}
        onOpenChange={(open) => {
          if (!open) setRotatedPlaintext(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Key Rotated</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <p className="text-tone-warning-foreground text-sm">
              Copy this new key now — it will not be shown again. The previous key is immediately
              invalidated.
            </p>
            <div className="bg-muted rounded-md p-3">
              <code className="text-xs break-all">{rotatedPlaintext?.plaintext}</code>
            </div>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void navigator.clipboard.writeText(rotatedPlaintext?.plaintext ?? '')}
            >
              Copy to Clipboard
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Edit scopes dialog */}
      <Dialog open={editingKey !== null} onOpenChange={scopesDialog.onOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit scopes of {editingKey?.name}</DialogTitle>
          </DialogHeader>
          <KeyScopeFields
            idPrefix="edit-scope"
            draft={editScopes}
            onChange={setEditScopes}
            canSetCustomScopes={canSetCustomScopes}
          />
          <SaveError failure={scopesFailure.failure} />
          <DialogFooter>
            <Button
              {...scopesDialog.actionProps({ disabled: scopesOfDraft(editScopes).length === 0 })}
              onClick={(e) => scopesDialog.confirm(e, handleSaveScopes)}
            >
              {savingScopes ? 'Saving...' : 'Save Scopes'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Create Key Dialog */}
      <Dialog open={createDialogOpen} onOpenChange={createDialog.onOpenChange}>
        <DialogTrigger asChild>
          <Button size="sm">Create API Key</Button>
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{showPlaintext ? 'API Key Created' : 'Create MCP API Key'}</DialogTitle>
          </DialogHeader>

          {showPlaintext ? (
            <div className="space-y-4">
              <p className="text-tone-warning-foreground text-sm">
                Copy this key now — it will not be shown again.
              </p>
              <div className="bg-muted rounded-md p-3">
                <code className="text-xs break-all">{showPlaintext}</code>
              </div>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void navigator.clipboard.writeText(showPlaintext)}
              >
                Copy to Clipboard
              </Button>
            </div>
          ) : (
            <div className="space-y-4">
              <div>
                <Label htmlFor="key-name">
                  Name
                  <FieldHelp title="Key Name">
                    A descriptive name to identify this key (e.g. &quot;Cursor&quot;, &quot;CI
                    Pipeline&quot;).
                  </FieldHelp>
                </Label>
                <Input
                  id="key-name"
                  value={newKeyName}
                  onChange={(e) => setNewKeyName(e.target.value)}
                  placeholder="e.g. Cursor"
                />
              </div>

              <KeyScopeFields
                idPrefix="scope"
                draft={newKeyScopes}
                onChange={setNewKeyScopes}
                canSetCustomScopes={canSetCustomScopes}
              />

              <div>
                <Label htmlFor="key-expiry">
                  Expiry
                  <FieldHelp title="Key Expiry">
                    Optional expiration date. After this date the key will be rejected. Leave blank
                    for no expiry.
                  </FieldHelp>
                </Label>
                <Input
                  id="key-expiry"
                  type="datetime-local"
                  value={newKeyExpiry}
                  onChange={(e) => setNewKeyExpiry(e.target.value)}
                />
              </div>

              <div>
                <Label htmlFor="key-rate-limit">
                  Rate Limit Override
                  <FieldHelp title="Per-Key Rate Limit">
                    Override the global rate limit for this specific key. Leave blank to use the
                    server-wide default. Value is requests per minute.
                  </FieldHelp>
                </Label>
                <Input
                  id="key-rate-limit"
                  type="number"
                  min={1}
                  max={10000}
                  value={newKeyRateLimit}
                  onChange={(e) => setNewKeyRateLimit(e.target.value)}
                  placeholder="e.g. 120"
                />
              </div>
            </div>
          )}

          <SaveError failure={createFailure.failure} />

          <DialogFooter>
            {!showPlaintext && (
              <Button
                {...createDialog.actionProps({
                  disabled: !newKeyName.trim() || scopesOfDraft(newKeyScopes).length === 0,
                })}
                onClick={(e) => createDialog.confirm(e, handleCreate)}
              >
                {creating ? 'Creating...' : 'Create Key'}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <SaveError failure={listFailure.failure} />

      {/* Keys Table */}
      <TableCard label="API keys">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>
                <Tip label="A descriptive label you chose when creating the key">
                  <span>Name</span>
                </Tip>
              </TableHead>
              <TableHead>
                <Tip label="First characters of the key — used to identify it (full key is never stored)">
                  <span>Key Prefix</span>
                </Tip>
              </TableHead>
              <TableHead>
                <Tip label="Permissions granted to this key (e.g. tools:execute, resources:read, or a tool's own scope)">
                  <span>Scopes</span>
                </Tip>
              </TableHead>
              <TableHead>
                <Tip label="Active keys can authenticate — revoked keys are permanently disabled">
                  <span>Status</span>
                </Tip>
              </TableHead>
              <TableHead>
                <Tip label="When this key expires — blank means no expiry">
                  <span>Expires</span>
                </Tip>
              </TableHead>
              <TableHead>
                <Tip label="Per-key requests/min override — blank uses global limit">
                  <span>Rate Limit</span>
                </Tip>
              </TableHead>
              <TableHead>
                <Tip label="When an MCP client last used this key to make a request">
                  <span>Last Used</span>
                </Tip>
              </TableHead>
              <TableHead>
                <Tip label="When this API key was created">
                  <span>Created</span>
                </Tip>
              </TableHead>
              <TableHead className="w-[200px]" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {keys.length === 0 ? (
              <TableRow>
                <TableCell colSpan={9} className="text-muted-foreground py-8 text-center">
                  No API keys yet. Create one to allow MCP clients to connect.
                </TableCell>
              </TableRow>
            ) : (
              keys.map((key) => {
                const expired = isExpired(key.expiresAt);
                return (
                  <TableRow
                    key={key.id}
                    className={!key.isActive || expired ? 'opacity-50' : undefined}
                  >
                    <TableCell className="font-medium">{key.name}</TableCell>
                    <TableCell>
                      <code className="text-xs">{key.keyPrefix}...</code>
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-1">
                        {key.scopes.map((s) => (
                          <Badge key={s} variant="outline" className="text-[10px]">
                            {s}
                          </Badge>
                        ))}
                      </div>
                    </TableCell>
                    <TableCell>
                      {expired ? (
                        <Badge variant="secondary">Expired</Badge>
                      ) : (
                        <Badge variant={key.isActive ? 'default' : 'destructive'}>
                          {key.isActive ? 'Active' : 'Revoked'}
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-muted-foreground text-xs">
                      {key.expiresAt ? new Date(key.expiresAt).toLocaleDateString() : '—'}
                    </TableCell>
                    <TableCell className="text-muted-foreground text-xs">
                      {key.rateLimitOverride ? `${key.rateLimitOverride}/min` : 'default'}
                    </TableCell>
                    <TableCell className="text-muted-foreground text-xs">
                      {key.lastUsedAt ? new Date(key.lastUsedAt).toLocaleDateString() : 'Never'}
                    </TableCell>
                    <TableCell className="text-muted-foreground text-xs">
                      {new Date(key.createdAt).toLocaleDateString()}
                    </TableCell>
                    <TableCell>
                      <div className="flex gap-1">
                        {key.isActive && (
                          <>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                scopesFailure.clear();
                                setEditScopes(draftOfScopes(key.scopes));
                                setEditingKey(key);
                              }}
                              className="text-xs"
                            >
                              Scopes
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => void handleRotate(key)}
                              disabled={rotatingId === key.id}
                              className="text-xs"
                            >
                              {rotatingId === key.id ? 'Rotating...' : 'Rotate'}
                            </Button>
                            <AlertDialog
                              open={revokeId === key.id}
                              onOpenChange={revokeDialog.onOpenChange}
                            >
                              <AlertDialogTrigger asChild>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="text-destructive text-xs"
                                  onClick={() => setRevokeId(key.id)}
                                >
                                  Revoke
                                </Button>
                              </AlertDialogTrigger>
                              <AlertDialogContent>
                                <AlertDialogHeader>
                                  <AlertDialogTitle>Revoke API key?</AlertDialogTitle>
                                  <AlertDialogDescription>
                                    This will immediately invalidate the key. Any MCP clients using
                                    it will lose access. This action cannot be undone.
                                  </AlertDialogDescription>
                                </AlertDialogHeader>
                                <SaveError failure={revokeFailure.failure} />
                                <AlertDialogFooter>
                                  <AlertDialogCancel {...revokeDialog.cancelProps}>
                                    Cancel
                                  </AlertDialogCancel>
                                  {/* Closes only on success, so a failure stays readable here. */}
                                  <AlertDialogAction
                                    className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                                    {...revokeDialog.actionProps()}
                                    onClick={(e) =>
                                      revokeDialog.confirm(e, () => handleRevoke(key.id))
                                    }
                                  >
                                    Revoke
                                  </AlertDialogAction>
                                </AlertDialogFooter>
                              </AlertDialogContent>
                            </AlertDialog>
                          </>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </TableCard>
    </div>
  );
}
