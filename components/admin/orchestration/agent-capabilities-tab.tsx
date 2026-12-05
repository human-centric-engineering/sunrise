'use client';

/**
 * AgentCapabilitiesTab (Phase 4 Session 4.2)
 *
 * Tab 4 body of the AgentForm. Two-column layout:
 *
 *   - Left ("Attached")  — `AiAgentCapability` pivot rows for this agent.
 *     Each row has an `isEnabled` Switch, a Configure button (opens a small
 *     dialog with a JSON `customConfig` editor + a `customRateLimit` input),
 *     and a Detach button.
 *   - Right ("Available") — every `AiCapability` not currently attached.
 *     Each row has an Attach button.
 *
 * All mutations hit the Phase 3 pivot routes and refetch the left column.
 * A refused attach, detach or switch shows in one `<SaveError>` above the
 * lists; the configure dialog shows its own above its buttons (§124).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2, Search } from 'lucide-react';
import { z } from 'zod';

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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { SaveError } from '@/components/forms/form-error';
import { apiClient, apiErrorFromResponse, APIClientError } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { parseApiResponse } from '@/lib/api/parse-response';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';
import { useCommittedDialog } from '@/lib/hooks/use-committed-dialog';
import type { AiAgentCapability, AiCapability } from '@/types/prisma';

/**
 * Narrow shape of the binding-save response `meta` field. The server
 * sets `meta.warnings.missingEnvVars` when a saved customConfig
 * references env vars that are not currently set on the host.
 * Validating with Zod (rather than asserting via `as`) keeps the
 * client robust against future server-side shape changes — drift
 * trips the parse instead of silently disabling the warning.
 */
const bindingMetaSchema = z.object({
  warnings: z
    .object({
      missingEnvVars: z.array(z.string()).optional(),
      // Names a customer org may not use, and the prefix that would make them
      // usable (§111 t-811). Absent for the install org.
      unavailableEnvVars: z.array(z.string()).optional(),
      envVarPrefix: z.string().optional(),
    })
    .optional(),
});

type AttachedLink = AiAgentCapability & { capability: AiCapability };

const ALL_CATEGORIES = '__all__';

/**
 * Pinned to the top of the Available list: knowledge access settings do
 * nothing without this tool, so it's the one most agents need first.
 */
const PINNED_CAPABILITY_SLUG = 'search_knowledge_base';

export interface AgentCapabilitiesTabProps {
  agentId: string;
  /**
   * The agent is a platform agent whose bindings are the platform's (§116
   * t-725): the API refuses attach, detach and the on/off switch, so they are
   * hidden or disabled. Configure (custom config and rate limit) stays the
   * org's: the reconcile never writes either.
   */
  bindingsLocked?: boolean;
}

export function AgentCapabilitiesTab({
  agentId,
  bindingsLocked = false,
}: AgentCapabilitiesTabProps) {
  const [attached, setAttached] = useState<AttachedLink[] | null>(null);
  const [catalogue, setCatalogue] = useState<AiCapability[] | null>(null);
  const [loading, setLoading] = useState(true);
  // Load failures only; a refused attach / detach / switch goes to `listSave`.
  const [error, setError] = useState<string | null>(null);
  const listSave = useSaveFailure({
    fallback: 'Could not update the capability. Try again.',
    fields: NO_SERVER_FIELDS,
  });
  const { clear: clearList, report: reportList } = listSave;
  const [configureTarget, setConfigureTarget] = useState<AttachedLink | null>(null);
  const [usage, setUsage] = useState<Record<string, number> | null>(null);
  const [availableSearch, setAvailableSearch] = useState('');
  const [availableCategory, setAvailableCategory] = useState<string>(ALL_CATEGORIES);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const fetchUsage = useCallback(async () => {
    try {
      const data = await apiClient.get<{ usage: Record<string, number> }>(
        API.ADMIN.ORCHESTRATION.agentCapabilitiesUsage(agentId)
      );
      setUsage(data.usage);
    } catch {
      // Usage is non-critical — silently ignore fetch failures
    }
  }, [agentId]);

  const fetchAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [links, caps] = await Promise.all([
        apiClient.get<AttachedLink[]>(API.ADMIN.ORCHESTRATION.agentCapabilities(agentId)),
        apiClient.get<AiCapability[]>(API.ADMIN.ORCHESTRATION.CAPABILITIES),
      ]);
      setAttached(links);
      setCatalogue(caps);
    } catch (err) {
      setError(err instanceof APIClientError ? err.message : 'Could not load capabilities.');
    } finally {
      setLoading(false);
    }
  }, [agentId]);

  useEffect(() => {
    void fetchAll();
    void fetchUsage();
  }, [fetchAll, fetchUsage]);

  useEffect(() => {
    intervalRef.current = setInterval(() => void fetchUsage(), 15_000);
    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, [fetchUsage]);

  const handleAttach = useCallback(
    async (cap: AiCapability) => {
      clearList();
      try {
        await apiClient.post(API.ADMIN.ORCHESTRATION.agentCapabilities(agentId), {
          body: { capabilityId: cap.id },
        });
        await fetchAll();
      } catch (err) {
        reportList(err, `Couldn't attach "${cap.name}"`);
      }
    },
    [agentId, fetchAll, clearList, reportList]
  );

  const handleDetach = useCallback(
    async (link: AttachedLink) => {
      clearList();
      try {
        await apiClient.delete(
          API.ADMIN.ORCHESTRATION.agentCapabilityById(agentId, link.capabilityId)
        );
        await fetchAll();
      } catch (err) {
        reportList(err, `Couldn't detach "${link.capability.name}"`);
      }
    },
    [agentId, fetchAll, clearList, reportList]
  );

  const handleToggleEnabled = useCallback(
    async (link: AttachedLink, nextEnabled: boolean) => {
      clearList();
      try {
        await apiClient.patch(
          API.ADMIN.ORCHESTRATION.agentCapabilityById(agentId, link.capabilityId),
          {
            body: { isEnabled: nextEnabled },
          }
        );
        await fetchAll();
      } catch (err) {
        reportList(err, `Couldn't update "${link.capability.name}"`);
      }
    },
    [agentId, fetchAll, clearList, reportList]
  );

  const available = useMemo(() => {
    const attachedIds = new Set(attached?.map((l) => l.capabilityId) ?? []);
    return (catalogue?.filter((c) => !attachedIds.has(c.id)) ?? []).slice().sort((a, b) => {
      // Pin the knowledge-search capability to the top, then sort by name.
      if (a.slug === PINNED_CAPABILITY_SLUG) return -1;
      if (b.slug === PINNED_CAPABILITY_SLUG) return 1;
      return a.name.localeCompare(b.name);
    });
  }, [catalogue, attached]);

  const availableCategories = useMemo(
    () => Array.from(new Set(available.map((c) => c.category))).sort(),
    [available]
  );

  const filteredAvailable = useMemo(() => {
    const q = availableSearch.trim().toLowerCase();
    return available.filter((c) => {
      if (availableCategory !== ALL_CATEGORIES && c.category !== availableCategory) return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.slug.toLowerCase().includes(q) ||
        (c.description?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [available, availableSearch, availableCategory]);

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-sm">
        <Loader2 className="h-4 w-4 animate-spin" />
        Loading capabilities…
      </div>
    );
  }

  function usageBadge(link: AttachedLink) {
    const calls = usage?.[link.capability.slug] ?? 0;
    const limit = link.customRateLimit ?? link.capability.rateLimit;

    if (limit == null) {
      if (calls === 0) return null;
      return (
        <Badge variant="outline" className="text-muted-foreground text-xs font-normal">
          {calls} calls/min
        </Badge>
      );
    }

    const ratio = calls / limit;
    let colorClass = 'text-muted-foreground';
    if (ratio >= 1) colorClass = 'text-red-600';
    else if (ratio >= 0.8) colorClass = 'text-amber-600';

    return (
      <Badge variant="outline" className={`text-xs font-normal ${colorClass}`}>
        {calls} / {limit} /min
      </Badge>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-1.5">
        <h3 className="text-sm font-medium">Capabilities</h3>
        <FieldHelp
          title="About capabilities"
          ariaLabel="About capabilities"
          contentClassName="w-96 max-w-[calc(100vw-2rem)]"
        >
          <p>
            Capabilities are tools the agent can call mid-conversation — functions like searching a
            knowledge base, looking up an order, sending an email, or hitting an external API. The
            model decides when to invoke them based on the user&apos;s message, calls them with
            arguments it generates, and feeds the result back into its reply.
          </p>
          <p className="mt-2">
            Attach the ones this agent needs from <strong>Available</strong> (right). Use the switch
            on each <strong>Attached</strong> row to enable or disable a tool without detaching it.{' '}
            <strong>Configure</strong> sets per-agent overrides (custom config, rate limit) that
            merge over the capability&apos;s defaults at call time. New capabilities are created in
            Admin → Orchestration → Capabilities.
          </p>
        </FieldHelp>
      </div>

      {bindingsLocked && (
        <p
          data-testid="platform-bindings-note"
          className="text-muted-foreground rounded-md border px-3 py-2 text-sm"
        >
          This platform agent&apos;s capabilities are set by the platform and updated with each
          release, so they cannot be attached, detached or switched here. You can still set a
          per-agent config and rate limit under <strong>Configure</strong>.
        </p>
      )}

      {error && (
        <div className="border-destructive/50 bg-destructive/5 text-destructive rounded-md border px-3 py-2 text-sm">
          {error}
        </div>
      )}

      <SaveError failure={listSave.failure} />

      <div className={bindingsLocked ? 'grid gap-4' : 'grid gap-4 md:grid-cols-2'}>
        {/* Attached */}
        <section className="rounded-md border">
          <header className="border-b px-3 py-2 text-sm font-medium">Attached</header>
          {attached && attached.length > 0 ? (
            <ul className="divide-y">
              {attached.map((link) => (
                <li key={link.id} className="flex items-center justify-between gap-2 p-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <p className="truncate text-sm font-medium">{link.capability.name}</p>
                      {usageBadge(link)}
                    </div>
                    <p className="text-muted-foreground truncate font-mono text-xs">
                      {link.capability.slug}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Switch
                      checked={link.isEnabled}
                      onCheckedChange={(v) => void handleToggleEnabled(link, v)}
                      aria-label={`Toggle ${link.capability.name}`}
                      disabled={bindingsLocked}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setConfigureTarget(link)}
                      aria-label={`Configure ${link.capability.name}`}
                    >
                      Configure
                    </Button>
                    {!bindingsLocked && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="text-red-600"
                        onClick={() => void handleDetach(link)}
                        aria-label={`Detach ${link.capability.name}`}
                      >
                        Detach
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground p-3 text-sm">No capabilities attached yet.</p>
          )}
        </section>

        {/* Available — nothing here can be attached when the platform owns the bindings. */}
        {!bindingsLocked && (
          <section className="rounded-md border">
            <header className="space-y-2 border-b px-3 py-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium">Available</span>
                <span className="text-muted-foreground text-xs">
                  {filteredAvailable.length} of {available.length}
                </span>
              </div>
              {available.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative min-w-0 flex-1">
                    <Search className="text-muted-foreground absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2" />
                    <Input
                      value={availableSearch}
                      onChange={(e) => setAvailableSearch(e.target.value)}
                      placeholder="Search name, slug, description…"
                      className="h-8 pl-8 text-xs"
                      aria-label="Search available capabilities"
                    />
                  </div>
                  {availableCategories.length > 1 && (
                    <Select value={availableCategory} onValueChange={setAvailableCategory}>
                      <SelectTrigger
                        className="h-8 w-[140px] text-xs"
                        aria-label="Filter by category"
                      >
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
                  )}
                </div>
              )}
            </header>
            {filteredAvailable.length > 0 ? (
              <ul className="divide-y">
                {filteredAvailable.map((cap) => (
                  <li key={cap.id} className="flex items-center justify-between gap-2 p-3">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{cap.name}</p>
                      <p className="text-muted-foreground truncate font-mono text-xs">{cap.slug}</p>
                      {cap.description && (
                        <p className="text-muted-foreground mt-1 line-clamp-2 text-xs">
                          {cap.description}
                        </p>
                      )}
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void handleAttach(cap)}
                    >
                      Attach
                    </Button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground p-3 text-sm">
                {available.length === 0
                  ? 'Every capability is already attached.'
                  : 'No capabilities match the current search or category.'}
              </p>
            )}
          </section>
        )}
      </div>

      <ConfigureDialog
        link={configureTarget}
        onOpenChange={(open) => {
          if (!open) setConfigureTarget(null);
        }}
        onSaved={(opts) => {
          // When keepDialogOpen is requested, the dialog renders an
          // inline warning the admin has to acknowledge; the parent
          // still refreshes so the saved state is visible elsewhere.
          if (!opts?.keepDialogOpen) setConfigureTarget(null);
          void fetchAll();
        }}
        agentId={agentId}
      />
    </div>
  );
}

interface ConfigureDialogProps {
  link: AttachedLink | null;
  agentId: string;
  onOpenChange: (open: boolean) => void;
  onSaved: (opts?: { keepDialogOpen?: boolean }) => void;
}

function ConfigureDialog({ link, agentId, onOpenChange, onSaved }: ConfigureDialogProps) {
  // English-only (#1450): the console stays English, catalogued so an app can reword the tenant.
  const tEn = useTranslations('englishOnly.orchestration.capabilityBinding');
  const [configText, setConfigText] = useState('');
  const [rateLimit, setRateLimit] = useState<string>('');
  const save = useSaveFailure({
    fallback: 'Could not save capability config. Try again.',
    fields: NO_SERVER_FIELDS,
  });
  const [saving, setSaving] = useState(false);
  // Soft warning surfaced from the binding-save API meta when an
  // ${env:VAR} reference points at an unset env var. Save still
  // succeeds — admin may legitimately save before deploying the var.
  const [missingEnvVars, setMissingEnvVars] = useState<string[]>([]);
  const [unavailableEnvVars, setUnavailableEnvVars] = useState<{
    names: string[];
    prefix: string | null;
  }>({ names: [], prefix: null });

  useEffect(() => {
    if (link) {
      setConfigText(link.customConfig ? JSON.stringify(link.customConfig, null, 2) : '');
      setRateLimit(link.customRateLimit ? String(link.customRateLimit) : '');
      setMissingEnvVars([]);
      setUnavailableEnvVars({ names: [], prefix: null });
    }
  }, [link]);

  // Committed while the save runs; an earlier failure never greets a reopen.
  const dialog = useCommittedDialog({
    open: !!link,
    pending: saving,
    onClose: () => onOpenChange(false),
    clear: save.clear,
  });

  async function handleSave() {
    if (!link) return;
    setSaving(true);
    save.clear();
    try {
      // Blank clears the config (null), as a blank rate limit clears the
      // override below.
      let customConfig: unknown = null;
      if (configText.trim()) {
        try {
          customConfig = JSON.parse(configText);
        } catch {
          save.show('customConfig is not valid JSON.');
          setSaving(false);
          return;
        }
      }
      // Blank means "inherit the capability's limit", so it clears an
      // override (null) rather than leaving it untouched.
      const customRateLimit = rateLimit.trim() === '' ? null : Number(rateLimit);
      if (customRateLimit !== null && (!Number.isFinite(customRateLimit) || customRateLimit < 1)) {
        save.show('Rate limit must be a positive number.');
        setSaving(false);
        return;
      }

      // Use raw fetch + parseApiResponse so we can read the response
      // meta (apiClient.patch unwraps to data only). The save-time
      // missing-env-var warning lives on meta.warnings.missingEnvVars.
      const response = await fetch(
        API.ADMIN.ORCHESTRATION.agentCapabilityById(agentId, link.capabilityId),
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ customConfig, customRateLimit }),
        }
      );
      if (!response.ok) throw await apiErrorFromResponse(response);
      const parsed = await parseApiResponse<unknown>(response);
      const meta = parsed.success ? bindingMetaSchema.safeParse(parsed.meta) : undefined;
      const missing = meta?.success ? (meta.data.warnings?.missingEnvVars ?? []) : [];
      const unavailable = meta?.success ? (meta.data.warnings?.unavailableEnvVars ?? []) : [];
      if (missing.length > 0 || unavailable.length > 0) {
        // Keep the dialog open so the admin sees the warning; refresh
        // the parent list in the background so the saved state is
        // visible elsewhere.
        setMissingEnvVars(missing);
        setUnavailableEnvVars({
          names: unavailable,
          prefix: meta?.success ? (meta.data.warnings?.envVarPrefix ?? null) : null,
        });
        onSaved({ keepDialogOpen: true });
        return;
      }
      onSaved();
    } catch (err) {
      save.report(err);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={!!link} onOpenChange={dialog.onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Configure {link?.capability.name}</DialogTitle>
          <DialogDescription>
            Per-agent overrides for this capability. These merge over the capability&apos;s defaults
            at dispatch time.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="grid gap-2">
            <Label htmlFor="custom-config">
              Custom config (JSON){' '}
              <FieldHelp title="Custom config">
                <p>
                  JSON key-value pairs passed to the capability handler when it runs. The expected
                  shape depends on the capability — open the capability&apos;s edit page and look at
                  the Execution tab for supported keys. Leave as <code>{'{}'}</code> to use the
                  capability&apos;s defaults.
                </p>
                <p className="mt-2">
                  <strong>Env-var templating.</strong> String values may contain{' '}
                  <code>${'{env:VAR_NAME}'}</code> references — resolved at call time against the
                  running process&apos;s env vars. Useful when the value itself is a credential
                  (e.g. a Slack incoming-webhook URL on <code>forcedUrl</code>, a literal
                  Authorization on <code>forcedHeaders</code>) and you want it to live in env vars
                  only, not in the database. A missing env var fails the call closed; rotation =
                  change one env var, no binding edit.
                </p>
              </FieldHelp>
            </Label>
            <Textarea
              id="custom-config"
              rows={8}
              value={configText}
              onChange={(e) => {
                setConfigText(e.target.value);
                // Hide the post-save warning as soon as the admin
                // edits the config — they're either fixing the env
                // var or changing the binding shape.
                if (missingEnvVars.length > 0) setMissingEnvVars([]);
                if (unavailableEnvVars.names.length > 0) {
                  setUnavailableEnvVars({ names: [], prefix: null });
                }
              }}
              className="font-mono text-xs"
              placeholder="{}"
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="custom-rate-limit">
              Custom rate limit (calls/min){' '}
              <FieldHelp title="Rate limit override">
                Override the capability&apos;s global rate limit for this agent only. Leave blank to
                inherit the limit set on the capability itself.
              </FieldHelp>
            </Label>
            <Input
              id="custom-rate-limit"
              type="number"
              min={1}
              value={rateLimit}
              onChange={(e) => setRateLimit(e.target.value)}
              placeholder="Leave blank to inherit"
            />
          </div>
          {unavailableEnvVars.names.length > 0 && (
            <div
              role="status"
              className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-700 dark:bg-amber-950"
              data-testid="unavailable-env-vars-warning"
            >
              <p className="font-medium text-amber-900 dark:text-amber-100">
                {tEn('unavailableTitle', { count: unavailableEnvVars.names.length })}
              </p>
              <ul className="mt-1 list-disc pl-5 text-amber-900 dark:text-amber-100">
                {unavailableEnvVars.names.map((name) => (
                  <li key={name}>
                    <code>{name}</code>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-amber-900 dark:text-amber-100">
                {tEn.rich('unavailableFix', {
                  prefix: unavailableEnvVars.prefix ?? tEn('prefixFallback'),
                  code: (chunks) => <code>{chunks}</code>,
                })}
              </p>
            </div>
          )}
          {missingEnvVars.length > 0 && (
            <div
              role="status"
              className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-700 dark:bg-amber-950"
              data-testid="missing-env-vars-warning"
            >
              <p className="font-medium text-amber-900 dark:text-amber-100">
                Saved — but {missingEnvVars.length === 1 ? 'an env var is' : 'env vars are'} not set
                in the running process:
              </p>
              <ul className="mt-1 list-disc pl-5 text-amber-900 dark:text-amber-100">
                {missingEnvVars.map((name) => (
                  <li key={name}>
                    <code>{name}</code>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-amber-900 dark:text-amber-100">
                The binding is saved, but calls will fail closed until you set{' '}
                {missingEnvVars.length === 1 ? 'this var' : 'these vars'} on the host and restart
                (or hot-reload, if your runtime supports it).
              </p>
            </div>
          )}
        </div>

        <SaveError failure={save.failure} />
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            {...dialog.cancelProps}
          >
            {missingEnvVars.length > 0 || unavailableEnvVars.names.length > 0 ? 'Close' : 'Cancel'}
          </Button>
          <Button
            type="button"
            {...dialog.actionProps()}
            onClick={(e) => dialog.confirm(e, handleSave)}
          >
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
