'use client';

/**
 * Knowledge Tags admin table — list + create + inline edit/delete.
 *
 * Keeps the surface area tight: tags are simple records (slug + name +
 * description), so the management UI doesn't need a separate detail page.
 * Edits happen inline in a small dialog; delete uses the API's
 * `force=true` second-confirmation pattern when the tag is in use.
 */

import { Fragment, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { ChevronDown, ChevronRight, Loader2, Pencil, Trash2 } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useSharedSettingsReadOnly } from '@/components/admin/shared-settings-access';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { SaveError } from '@/components/forms/form-error';
import { apiClient, APIClientError } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import type { SaveFailure } from '@/lib/errors/save-error';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';
import { useCommittedDialog } from '@/lib/hooks/use-committed-dialog';
import { ClientDate } from '@/components/ui/client-date';
import { createKnowledgeTagSchema } from '@/lib/validations/orchestration';
import type { PaginationMeta } from '@/types/api';
import type { KnowledgeTagListItem } from '@/types/orchestration';
import { TableCard } from '@/components/admin/page-parts/table-card';

/**
 * Mirror of the slug regex from `createKnowledgeTagSchema`. Used to derive a
 * suggested slug from the operator's tag name while the slug field is still
 * pristine — same shape the server will accept, so the auto-derived value
 * never needs an editing round-trip.
 */
function slugifyTagName(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

interface FieldErrors {
  slug?: string;
  name?: string;
  description?: string;
}

/**
 * Server path → the id of the dialog input that shows its message, so the
 * save error can focus it (`.context/ui/form-errors.md`).
 */
const TAG_FIELDS: Partial<Record<string, string>> = {
  slug: 'tag-slug',
  name: 'tag-name',
  description: 'tag-description',
};
const TAG_FIELD_KEYS = ['slug', 'name', 'description'] as const;

/** A failed save's field messages, keyed as the dialog shows them. */
function placedFieldErrors(failure: SaveFailure): FieldErrors {
  const out: FieldErrors = {};
  for (const key of TAG_FIELD_KEYS) {
    const placed = failure.fields.find((f) => f.field === TAG_FIELDS[key]);
    if (placed) out[key] = placed.message;
  }
  return out;
}

type DialogState =
  | { kind: 'closed' }
  | { kind: 'create' }
  | { kind: 'edit'; tag: KnowledgeTagListItem }
  | {
      kind: 'delete';
      tag: KnowledgeTagListItem;
      /**
       * `initial` — first confirm. `force-confirm` — operator opted to
       * strip the tag from N documents. `agent-blocked` — server refused
       * because at least one agent holds this as a grant; we surface
       * those agents so the operator can fix the dependency at source
       * before re-trying.
       */
      phase: 'initial' | 'force-confirm' | 'agent-blocked';
      blockedAgents?: Array<{ id: string; name: string; slug: string }>;
      /**
       * Grants (agent-blocked) or documents (force-confirm) another org
       * holds. A tag is global config: those count, but are never named.
       */
      otherOrgCount?: number;
      /** The caller's own grants, which can exceed the (capped) `blockedAgents` list. */
      ownGrantCount?: number;
    };

export interface KnowledgeTagsTableProps {
  initialTags: KnowledgeTagListItem[];
  initialMeta: PaginationMeta;
}

interface TagUsage {
  documents: Array<{
    id: string;
    name: string;
    fileName: string;
    scope: string;
    status: string;
  }>;
  agents: Array<{ id: string; name: string; slug: string; isActive: boolean }>;
  /** Other orgs' use of the tag: counted, never listed (t-731). */
  otherOrgDocumentCount?: number;
  otherOrgAgentCount?: number;
}

export function KnowledgeTagsTable({ initialTags }: KnowledgeTagsTableProps): React.ReactElement {
  const router = useRouter();
  const readOnly = useSharedSettingsReadOnly();
  // English-only (#1450): the console stays English, catalogued so an app can reword the tenant.
  const tEn = useTranslations('englishOnly.orchestration.knowledgeTags');
  // The action column is dropped when read-only; spanning rows follow it.
  const columnCount = 6 + (readOnly ? 0 : 1);
  const [tags, setTags] = useState<KnowledgeTagListItem[]>(initialTags);
  const [dialog, setDialog] = useState<DialogState>({ kind: 'closed' });
  const [busy, setBusy] = useState(false);
  // Each failure shows where its action was pressed: the create / edit and
  // delete dialogs above their buttons, the bulk delete above the table.
  const formFailure = useSaveFailure({
    fallback: 'Could not save the tag. Try again.',
    fields: TAG_FIELDS,
  });
  const deleteFailure = useSaveFailure({
    fallback: 'Could not delete the tag. Try again.',
    fields: NO_SERVER_FIELDS,
  });
  const listFailure = useSaveFailure({
    fallback: 'Could not delete the unused tags. Try again.',
    fields: NO_SERVER_FIELDS,
  });
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  // Opening the form clears the last save's field errors; the dialog clears
  // its failure as it opens, so one left by an earlier dialog never shows.
  function openForm(next: Extract<DialogState, { kind: 'create' | 'edit' }>): void {
    setFieldErrors({});
    setDialog(next);
  }

  // Drill-down state: which tag is expanded, and what data we've loaded.
  // Cached by tag id so re-opening the same row doesn't refetch.
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [usageByTag, setUsageByTag] = useState<Record<string, TagUsage>>({});
  const [usageLoading, setUsageLoading] = useState<string | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);

  async function toggleExpand(tag: KnowledgeTagListItem): Promise<void> {
    if (expandedId === tag.id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(tag.id);
    if (usageByTag[tag.id]) return; // already cached
    setUsageLoading(tag.id);
    setUsageError(null);
    try {
      const detail = await apiClient.get<TagUsage>(
        API.ADMIN.ORCHESTRATION.knowledgeTagById(tag.id)
      );
      setUsageByTag((prev) => ({
        ...prev,
        [tag.id]: {
          documents: detail?.documents ?? [],
          agents: detail?.agents ?? [],
          otherOrgDocumentCount: detail?.otherOrgDocumentCount ?? 0,
          otherOrgAgentCount: detail?.otherOrgAgentCount ?? 0,
        },
      }));
    } catch (err) {
      setUsageError(err instanceof APIClientError ? err.message : 'Failed to load tag usage');
    } finally {
      setUsageLoading(null);
    }
  }

  async function refresh(): Promise<void> {
    try {
      // apiClient unwraps the envelope; type param is the data shape itself.
      const list = await apiClient.get<KnowledgeTagListItem[]>(
        `${API.ADMIN.ORCHESTRATION.KNOWLEDGE_TAGS}?limit=100`
      );
      setTags(Array.isArray(list) ? list : []);
      router.refresh();
    } catch {
      // Non-fatal: keep the old list.
    }
  }

  // When rendered without server-seeded data (e.g. inside the Knowledge → Tags
  // tab, which doesn't pre-fetch), pull the current list on mount.
  useEffect(() => {
    if (initialTags.length === 0) {
      void refresh();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <SaveError failure={listFailure.failure} />

      <TableCard
        label="Knowledge tags"
        toolbar={
          !readOnly ? (
            <div className="flex items-center justify-between gap-2">
              <BulkDeleteUnusedButton
                tags={tags}
                onStart={listFailure.clear}
                onFailure={(err) => listFailure.report(err, "Couldn't delete the unused tags")}
                onRefresh={() => void refresh()}
              />
              <Button onClick={() => openForm({ kind: 'create' })}>New tag</Button>
            </div>
          ) : undefined
        }
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-8" />
              <TableHead>Name</TableHead>
              <TableHead>Slug</TableHead>
              <TableHead className="text-right">Documents</TableHead>
              <TableHead className="text-right">Agents</TableHead>
              <TableHead>Updated</TableHead>
              {!readOnly && <TableHead />}
            </TableRow>
          </TableHeader>
          <TableBody>
            {tags.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={columnCount}
                  className="text-muted-foreground py-12 text-center text-sm"
                >
                  {readOnly
                    ? tEn('readOnlyEmpty')
                    : 'No tags yet. Create one above, or run the backfill script to lift legacy knowledge-category strings into tags.'}
                </TableCell>
              </TableRow>
            ) : (
              tags.map((tag) => {
                const expanded = expandedId === tag.id;
                const usage = usageByTag[tag.id];
                const isLoadingUsage = usageLoading === tag.id;
                return (
                  <Fragment key={tag.id}>
                    <TableRow
                      className="hover:bg-muted/40 cursor-pointer"
                      onClick={() => void toggleExpand(tag)}
                    >
                      <TableCell className="py-2">
                        {expanded ? (
                          <ChevronDown className="text-muted-foreground h-4 w-4" />
                        ) : (
                          <ChevronRight className="text-muted-foreground h-4 w-4" />
                        )}
                      </TableCell>
                      <TableCell>
                        <div className="font-medium">{tag.name}</div>
                        {tag.description ? (
                          <div className="text-muted-foreground line-clamp-1 text-xs">
                            {tag.description}
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline" className="font-mono text-xs">
                          {tag.slug}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{tag.documentCount}</TableCell>
                      <TableCell className="text-right tabular-nums">{tag.agentCount}</TableCell>
                      <TableCell className="text-muted-foreground text-xs">
                        <ClientDate date={tag.updatedAt} />
                      </TableCell>
                      {!readOnly && (
                        <TableCell className="text-right">
                          <div className="flex justify-end gap-1">
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={(e) => {
                                e.stopPropagation();
                                openForm({ kind: 'edit', tag });
                              }}
                              aria-label={`Edit ${tag.name}`}
                            >
                              <Pencil className="h-4 w-4" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={(e) => {
                                e.stopPropagation();
                                setDialog({ kind: 'delete', tag, phase: 'initial' });
                              }}
                              aria-label={`Delete ${tag.name}`}
                            >
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          </div>
                        </TableCell>
                      )}
                    </TableRow>
                    {expanded ? (
                      <TableRow className="bg-muted/30">
                        <TableCell />
                        <TableCell colSpan={columnCount - 1} className="py-3">
                          <TagUsagePanel
                            loading={isLoadingUsage}
                            error={usageError && expandedId === tag.id ? usageError : null}
                            usage={usage}
                          />
                        </TableCell>
                      </TableRow>
                    ) : null}
                  </Fragment>
                );
              })
            )}
          </TableBody>
        </Table>
      </TableCard>

      <CreateOrEditDialog
        // Re-mount when transitioning between tags (or between create/edit/closed)
        // so the inner `useState` initialisers re-evaluate against the new
        // `existing` tag and pre-populate the form. Without this key, React
        // keeps the mounted instance and the initialisers run only on first
        // mount — when the dialog was still in its `closed` state and
        // `existing` was null — so editing an existing tag opens to blanks.
        key={dialog.kind === 'edit' ? `edit-${dialog.tag.id}` : dialog.kind}
        state={dialog}
        busy={busy}
        failure={formFailure.failure}
        clearFailure={formFailure.clear}
        fieldErrors={fieldErrors}
        onClearFieldError={(key) => setFieldErrors((prev) => ({ ...prev, [key]: undefined }))}
        onClose={() => {
          setDialog({ kind: 'closed' });
          setFieldErrors({});
        }}
        onPress={formFailure.clear}
        onSubmit={async (payload) => {
          setBusy(true);
          formFailure.clear();
          setFieldErrors({});
          try {
            if (dialog.kind === 'create') {
              await apiClient.post(API.ADMIN.ORCHESTRATION.KNOWLEDGE_TAGS, { body: payload });
            } else if (dialog.kind === 'edit') {
              await apiClient.patch(API.ADMIN.ORCHESTRATION.knowledgeTagById(dialog.tag.id), {
                body: payload,
              });
            }
            setDialog({ kind: 'closed' });
            await refresh();
          } catch (err) {
            // Fields the server named get their messages under the inputs;
            // the summary above the buttons says how many, or says what
            // failed (a slug conflict, a network error).
            setFieldErrors(placedFieldErrors(formFailure.report(err)));
          } finally {
            setBusy(false);
          }
        }}
      />

      <DeleteDialog
        state={dialog}
        busy={busy}
        failure={deleteFailure.failure}
        clearFailure={deleteFailure.clear}
        onClose={() => setDialog({ kind: 'closed' })}
        onConfirm={async () => {
          if (dialog.kind !== 'delete') return;
          setBusy(true);
          deleteFailure.clear();
          try {
            const url =
              dialog.phase === 'force-confirm'
                ? `${API.ADMIN.ORCHESTRATION.knowledgeTagById(dialog.tag.id)}?force=true`
                : API.ADMIN.ORCHESTRATION.knowledgeTagById(dialog.tag.id);
            await apiClient.delete(url);
            setDialog({ kind: 'closed' });
            await refresh();
          } catch (err) {
            if (err instanceof APIClientError && err.status === 409) {
              // Server tells us which guard tripped:
              //   - agent grants exist → `agent-blocked`, no escape hatch
              //   - documents only → `force-confirm`, operator can re-try with ?force
              const details = err.details ?? {};
              const count = (key: string): number => {
                const value = details[key];
                return typeof value === 'number' ? value : 0;
              };
              const agentCount = count('agentCount');
              if (agentCount > 0) {
                const otherOrgCount = count('otherOrgAgentCount');
                setDialog({
                  ...dialog,
                  phase: 'agent-blocked',
                  blockedAgents: Array.isArray(details.agents)
                    ? (details.agents as Array<{ id: string; name: string; slug: string }>)
                    : [],
                  otherOrgCount,
                  ownGrantCount: agentCount - otherOrgCount,
                });
              } else if (dialog.phase === 'initial') {
                setDialog({
                  ...dialog,
                  phase: 'force-confirm',
                  otherOrgCount: count('otherOrgDocumentCount'),
                });
              } else {
                deleteFailure.report(err);
              }
            } else {
              deleteFailure.report(err);
            }
          } finally {
            setBusy(false);
          }
        }}
      />
    </>
  );
}

interface DialogCommonProps {
  state: DialogState;
  busy: boolean;
  /** The failed save, shown above the dialog's buttons. */
  failure: SaveFailure | null;
  /** Clears that failure; the dialog calls it each time it opens. */
  clearFailure: () => void;
  onClose: () => void;
}

function CreateOrEditDialog({
  state,
  busy,
  failure,
  clearFailure,
  fieldErrors,
  onClearFieldError,
  onClose,
  onPress,
  onSubmit,
}: DialogCommonProps & {
  fieldErrors: FieldErrors;
  /** Fires on every press of Save, before client validation: clears the last failure. */
  onPress: () => void;
  /** Clear a single field error — fires on edit so the operator gets immediate feedback. */
  onClearFieldError: (key: keyof FieldErrors) => void;
  onSubmit: (payload: { slug: string; name: string; description?: string }) => Promise<void>;
}): React.ReactElement | null {
  const open = state.kind === 'create' || state.kind === 'edit';
  const existing = state.kind === 'edit' ? state.tag : null;

  // Initialisers run on mount; the parent remounts this component via a
  // tag-scoped `key` whenever the dialog transitions to a different tag,
  // so `existing` here is always the tag being edited (or null for create).
  const [slug, setSlug] = useState(existing?.slug ?? '');
  const [name, setName] = useState(existing?.name ?? '');
  const [description, setDescription] = useState(existing?.description ?? '');
  // When the operator hasn't typed in the slug field yet, auto-derive it from
  // the name. Once they edit slug manually, we stop overwriting it so a hand-
  // crafted slug isn't clobbered by further name keystrokes. Editing an
  // existing tag starts "dirty" so we never overwrite the persisted slug.
  const [slugDirty, setSlugDirty] = useState(existing !== null);
  const [localErrors, setLocalErrors] = useState<FieldErrors>({});

  // Committed while the save is in flight: Escape and an outside click
  // would otherwise close it before its failure arrives.
  const dialog = useCommittedDialog({ open, pending: busy, onClose, clear: clearFailure });

  if (!open) return null;

  const errs: FieldErrors = { ...fieldErrors, ...localErrors };

  function handleSubmit(): void {
    onPress();
    const payload = {
      slug: slug.trim(),
      name: name.trim(),
      description: description.trim() || undefined,
    };
    // Client-side validation against the same schema the server uses, so
    // operators see field-level feedback before the network round-trip.
    const parsed = createKnowledgeTagSchema.safeParse(payload);
    if (!parsed.success) {
      const next: FieldErrors = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path[0];
        if (key === 'slug' || key === 'name' || key === 'description') {
          if (!next[key]) next[key] = issue.message;
        }
      }
      setLocalErrors(next);
      return;
    }
    setLocalErrors({});
    void onSubmit(payload);
  }

  return (
    <Dialog open={open} onOpenChange={dialog.onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{existing ? 'Edit tag' : 'New tag'}</DialogTitle>
          <DialogDescription>
            Slug is the stable cross-environment key. Use lowercase letters, numbers, and hyphens
            only.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="tag-name">Name</Label>
            <Input
              id="tag-name"
              value={name}
              onChange={(e) => {
                const next = e.target.value;
                setName(next);
                onClearFieldError('name');
                setLocalErrors((p) => ({ ...p, name: undefined }));
                if (!slugDirty) {
                  setSlug(slugifyTagName(next));
                  onClearFieldError('slug');
                  setLocalErrors((p) => ({ ...p, slug: undefined }));
                }
              }}
              placeholder="e.g. Customer Support"
              disabled={busy}
              aria-invalid={errs.name ? true : undefined}
              aria-describedby={errs.name ? 'tag-name-error' : undefined}
            />
            {errs.name ? (
              <p id="tag-name-error" className="text-destructive text-xs">
                {errs.name}
              </p>
            ) : (
              <p className="text-muted-foreground text-xs">
                Human-readable label shown wherever this tag appears.
              </p>
            )}
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="tag-slug">Slug</Label>
            <Input
              id="tag-slug"
              value={slug}
              onChange={(e) => {
                setSlugDirty(true);
                setSlug(e.target.value);
                onClearFieldError('slug');
                setLocalErrors((p) => ({ ...p, slug: undefined }));
              }}
              placeholder="e.g. customer-support"
              disabled={busy}
              aria-invalid={errs.slug ? true : undefined}
              aria-describedby={errs.slug ? 'tag-slug-error' : 'tag-slug-help'}
            />
            {errs.slug ? (
              <p id="tag-slug-error" className="text-destructive text-xs">
                {errs.slug}
              </p>
            ) : (
              <p id="tag-slug-help" className="text-muted-foreground text-xs">
                Lowercase letters, numbers, and hyphens only.{' '}
                {existing
                  ? "Renaming is safe — documents and agents reference the tag by its internal id, not its slug, so existing links won't break."
                  : 'Auto-derived from the name until you edit it.'}
              </p>
            )}
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="tag-description">Description (optional)</Label>
            <Textarea
              id="tag-description"
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
                onClearFieldError('description');
                setLocalErrors((p) => ({ ...p, description: undefined }));
              }}
              rows={3}
              placeholder="What kind of documents belong under this tag?"
              disabled={busy}
              aria-invalid={errs.description ? true : undefined}
              aria-describedby={errs.description ? 'tag-description-error' : undefined}
            />
            {errs.description ? (
              <p id="tag-description-error" className="text-destructive text-xs">
                {errs.description}
              </p>
            ) : null}
          </div>
        </div>
        <SaveError failure={failure} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} {...dialog.cancelProps}>
            Cancel
          </Button>
          <Button {...dialog.actionProps()} onClick={(e) => dialog.confirm(e, handleSubmit)}>
            {existing ? 'Save changes' : 'Create tag'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DeleteDialog({
  state,
  busy,
  failure,
  clearFailure,
  onClose,
  onConfirm,
}: DialogCommonProps & { onConfirm: () => Promise<void> }): React.ReactElement | null {
  // English-only (#1450): the console stays English, catalogued so an app can reword the tenant.
  const tEn = useTranslations('englishOnly.orchestration.knowledgeTags');
  // Committed while the delete runs: Escape waits for it.
  const dialog = useCommittedDialog({
    open: state.kind === 'delete',
    pending: busy,
    onClose,
    clear: clearFailure,
  });

  if (state.kind !== 'delete') return null;
  const { tag, phase, blockedAgents, otherOrgCount = 0, ownGrantCount = 0 } = state;
  // The server names at most 50 of the caller's own grants; say how many more.
  const unlistedOwnGrants = Math.max(0, ownGrantCount - (blockedAgents?.length ?? 0));

  const isAgentBlocked = phase === 'agent-blocked';
  const isForceConfirm = phase === 'force-confirm';

  return (
    <Dialog open onOpenChange={dialog.onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {isAgentBlocked ? 'Cannot delete' : 'Delete'} &ldquo;{tag.name}&rdquo;
            {isAgentBlocked ? '' : '?'}
          </DialogTitle>
          <DialogDescription>
            {isAgentBlocked
              ? 'This tag is currently granted to one or more agents. Remove the grant from each agent first, then come back here to delete the tag.'
              : isForceConfirm
                ? 'This tag is applied to documents but no agents depend on it. Deleting it will strip the tag from those documents (their content stays). Cannot be undone.'
                : 'Cannot be undone.'}
          </DialogDescription>
        </DialogHeader>

        {isAgentBlocked && blockedAgents && blockedAgents.length > 0 ? (
          <div className="rounded-md border p-3">
            <p className="text-muted-foreground mb-2 text-xs">
              {blockedAgents.length} agent{blockedAgents.length === 1 ? '' : 's'} hold this grant:
            </p>
            <ul className="space-y-1.5">
              {blockedAgents.map((a) => (
                <li key={a.id}>
                  <Link
                    href={`/admin/orchestration/agents/${a.id}`}
                    className="text-primary text-sm hover:underline"
                  >
                    {a.name}
                  </Link>
                  <span className="text-muted-foreground ml-2 font-mono text-xs">{a.slug}</span>
                </li>
              ))}
            </ul>
            {unlistedOwnGrants > 0 ? (
              <p className="text-muted-foreground mt-2 text-xs">
                {tEn('moreInThisOrg', { count: unlistedOwnGrants })}
              </p>
            ) : null}
          </div>
        ) : null}

        {(isAgentBlocked || isForceConfirm) && otherOrgCount > 0 ? (
          <p className="border-tone-warning-foreground/30 bg-tone-warning text-tone-warning-foreground rounded-md border p-3 text-sm">
            {isAgentBlocked
              ? tEn('otherOrgGrants', { count: otherOrgCount })
              : tEn('otherOrgDocuments', { count: otherOrgCount })}
          </p>
        ) : null}

        <SaveError failure={failure} />

        <DialogFooter>
          <Button variant="ghost" onClick={onClose} {...dialog.cancelProps}>
            {isAgentBlocked ? 'Close' : 'Cancel'}
          </Button>
          {isAgentBlocked ? null : (
            <Button
              variant="destructive"
              {...dialog.actionProps()}
              onClick={(e) => dialog.confirm(e, onConfirm)}
            >
              {isForceConfirm ? 'Delete anyway' : 'Delete'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function BulkDeleteUnusedButton({
  tags,
  onStart,
  onFailure,
  onRefresh,
}: {
  tags: KnowledgeTagListItem[];
  /** Clears the list's save failure as the bulk delete starts. */
  onStart: () => void;
  /** Reports a failed bulk delete into the list's save failure, above the table. */
  onFailure: (err: unknown) => void;
  onRefresh: () => void;
}): React.ReactElement | null {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const unused = tags.filter((t) => t.documentCount === 0 && t.agentCount === 0);
  if (unused.length === 0) {
    return <span className="text-muted-foreground text-xs">All tags are in use.</span>;
  }

  async function run(): Promise<void> {
    setBusy(true);
    onStart();
    // Serial DELETEs — the route doesn't accept a bulk operation. For ~10s
    // of tags this is fine; if this grows we'd want a `?bulk=` POST.
    try {
      for (const t of unused) {
        await apiClient.delete(API.ADMIN.ORCHESTRATION.knowledgeTagById(t.id));
      }
      setConfirming(false);
      onRefresh();
    } catch (e) {
      onFailure(e);
      // Tags deleted before the failure are gone: show the list as it is now.
      onRefresh();
    } finally {
      setBusy(false);
    }
  }

  if (!confirming) {
    return (
      <Button variant="outline" size="sm" onClick={() => setConfirming(true)}>
        <Trash2 className="mr-1.5 h-3.5 w-3.5" />
        Delete {unused.length} unused tag{unused.length === 1 ? '' : 's'}
      </Button>
    );
  }

  return (
    <div className="flex items-center gap-2">
      <span className="text-xs">
        Delete {unused.length} unused tag{unused.length === 1 ? '' : 's'}?
      </span>
      <Button
        variant="destructive"
        size="sm"
        onClick={() => {
          void run();
        }}
        disabled={busy}
      >
        {busy ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
        Confirm
      </Button>
      <Button variant="ghost" size="sm" onClick={() => setConfirming(false)} disabled={busy}>
        Cancel
      </Button>
    </div>
  );
}

function TagUsagePanel({
  loading,
  error,
  usage,
}: {
  loading: boolean;
  error: string | null;
  usage: TagUsage | undefined;
}): React.ReactElement {
  // English-only (#1450): the console stays English, catalogued so an app can reword the tenant.
  const tEn = useTranslations('englishOnly.orchestration.knowledgeTags');
  if (loading) {
    return (
      <div className="text-muted-foreground flex items-center gap-2 text-xs">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        Loading usage…
      </div>
    );
  }
  if (error) {
    return <p className="text-destructive text-xs">{error}</p>;
  }
  if (!usage) return <p className="text-muted-foreground text-xs">No data.</p>;

  const docCount = usage.documents.length;
  const agentCount = usage.agents.length;
  const otherDocs = usage.otherOrgDocumentCount ?? 0;
  const otherAgents = usage.otherOrgAgentCount ?? 0;
  // A tag is global config: other orgs' use is counted here, never listed.
  const elsewhere =
    otherDocs + otherAgents > 0 ? (
      <p className="text-muted-foreground text-xs md:col-span-2">
        {tEn('alsoUsedElsewhere', { docs: otherDocs, grants: otherAgents })}
      </p>
    ) : null;

  if (docCount === 0 && agentCount === 0 && elsewhere) {
    return <div className="grid gap-4 md:grid-cols-2">{elsewhere}</div>;
  }

  if (docCount === 0 && agentCount === 0) {
    return (
      <p className="text-muted-foreground text-xs">
        Nothing references this tag yet. Apply it to a document (via the document table) or grant it
        to an agent (via the agent form&apos;s Knowledge access section) to put it to work.
      </p>
    );
  }

  return (
    <div className="grid gap-4 md:grid-cols-2">
      {elsewhere}
      <div className="grid gap-1">
        <div className="text-muted-foreground text-xs font-medium tracking-wide uppercase">
          Documents ({docCount})
        </div>
        {docCount === 0 ? (
          <p className="text-muted-foreground text-xs">No documents tagged.</p>
        ) : (
          <ul className="space-y-1 text-sm">
            {usage.documents.map((doc) => (
              <li key={doc.id} className="flex items-center gap-2">
                <Badge variant="outline" className="px-1 text-[10px]">
                  {doc.scope}
                </Badge>
                <span className="truncate">{doc.name}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="grid gap-1">
        <div className="text-muted-foreground text-xs font-medium tracking-wide uppercase">
          Agents granted this tag ({agentCount})
        </div>
        {agentCount === 0 ? (
          <p className="text-muted-foreground text-xs">
            No agent currently scopes its knowledge access to this tag.
          </p>
        ) : (
          <ul className="space-y-1 text-sm">
            {usage.agents.map((agent) => (
              <li key={agent.id} className="flex items-center gap-2">
                {agent.isActive ? null : (
                  <Badge variant="outline" className="px-1 text-[10px]">
                    inactive
                  </Badge>
                )}
                <Link
                  href={`/admin/orchestration/agents/${agent.id}`}
                  className="truncate hover:underline"
                >
                  {agent.name}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
