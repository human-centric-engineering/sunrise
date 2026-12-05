'use client';

/**
 * ProvidersList (Phase 4 Session 4.3)
 *
 * Card grid rendering every provider config. Providers are typically
 * ≤ 6 rows with distinctive state (status dot, local badge, model
 * count) that reads better as cards than a table row.
 *

 * State rules for the status dot:
 *
 *   - **Green** — `/test` returned `ok: true`, either from an automatic
 *     probe on mount or a manual `ProviderTestButton` click.
 *   - **Red**  — `/test` returned `ok: false` OR `apiKeyPresent === false`
 *     on a non-local provider.
 *   - **Blue (pulsing)** — automatic probe in flight.
 *   - **Grey** — not tested (no API key check pending; rare in practice
 *     because the auto-probe fires immediately on mount).
 *
 * On mount, every provider with an API key (or `isLocal`) is auto-probed
 * via a single `POST /providers/test-bulk` — the server runs each
 * `testConnection()` concurrently and returns one row per id. Replaces an
 * earlier N+1 fan-out (one POST per provider id from the browser).
 * Results are cached client-side for 10 minutes via `provider-test-cache`
 * so repeat visits and form-edit round-trips don't cause a request storm.
 * The model count is lazy-fetched per card after first paint with a
 * 60-second client-side cache to avoid redundant N+1 fetches.
 *
 * Additional card features:
 *   - **Circuit breaker badge** — orange/yellow warning when the
 *     breaker is open or half-open, with a Reset button.
 *   - **Reactivate** — dropdown action for inactive providers;
 *     PATCHes `{ isActive: true }` without navigating to the form.
 *   - **Soft-delete** — confirmation dialog sets `isActive = false`;
 *     the card stays visible with an Inactive badge.
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  AlertTriangle,
  Cpu,
  MoreHorizontal,
  Eye,
  Pencil,
  Plus,
  Power,
  PowerOff,
  RotateCcw,
  Trash2,
} from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { SaveError } from '@/components/forms/form-error';
import { apiClient } from '@/lib/api/client';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';
import { API } from '@/lib/api/endpoints';
import { z } from 'zod';
import type { AiProviderConfig } from '@/types/prisma';
import {
  DeleteProviderDialog,
  type DeleteProviderTarget,
} from '@/components/admin/orchestration/delete-provider-dialog';
import {
  PermanentDeleteProviderDialog,
  type PermanentDeleteTarget,
} from '@/components/admin/orchestration/permanent-delete-provider-dialog';
import {
  ProviderModelsPanel,
  type ProviderModelInfo,
} from '@/components/admin/orchestration/provider-models-panel';
import { ProviderDetectionsBanner } from '@/components/admin/orchestration/provider-detections-banner';
import { useSharedSettingsReadOnly } from '@/components/admin/shared-settings-access';
import {
  ProviderTestButton,
  type ProviderTestResult,
} from '@/components/admin/orchestration/provider-test-button';
import {
  clearCachedTestResult,
  getCachedTestResult,
  setCachedTestResult,
} from '@/lib/orchestration/provider-test-cache';

export interface ProviderRow extends AiProviderConfig {
  apiKeyPresent: boolean;
  circuitBreaker?: {
    state: 'closed' | 'open' | 'half-open';
    failureCount: number;
    openedAt: string | null;
  };
}

// Sunrise envelope shape for the post-create refetch. The inner row
// schema validates every field this component reads — id/slug/etc. for
// state, providerType/baseUrl/apiKeyEnvVar for status logic, and the
// optional circuitBreaker block for the dot colour. Unknown extras pass
// through (`.passthrough()`) so the schema doesn't break if a future
// admin endpoint adds fields the UI doesn't yet know about.
const providerRowSchema = z
  .object({
    id: z.string(),
    slug: z.string(),
    name: z.string(),
    providerType: z.string(),
    baseUrl: z.string().nullable(),
    apiKeyEnvVar: z.string().nullable(),
    isLocal: z.boolean(),
    isActive: z.boolean(),
    metadata: z.unknown().nullable(),
    timeoutMs: z.number().nullable(),
    maxRetries: z.number().nullable(),
    // Not read here, but `ProviderRow` (the Prisma row) carries it, and the
    // cast below needs the schema to as well. Optional so a response without
    // it (an older instance mid-deploy) still parses.
    jurisdiction: z.string().nullable().optional(),
    // Read for the Trusted badge (§130). Defaulted, so a response without it
    // (an older instance mid-deploy) reads as untrusted.
    trustedForConfidential: z.boolean().optional().default(false),
    createdBy: z.string(),
    createdAt: z.union([z.string(), z.date()]),
    updatedAt: z.union([z.string(), z.date()]),
    apiKeyPresent: z.boolean(),
    circuitBreaker: z
      .object({
        state: z.enum(['closed', 'open', 'half-open']),
        failureCount: z.number(),
        openedAt: z.string().nullable(),
      })
      .optional(),
  })
  .passthrough();

const refreshResponseSchema = z.object({
  success: z.literal(true),
  data: z.array(providerRowSchema),
});

export interface ProvidersListProps {
  initialProviders: ProviderRow[];
  /**
   * Server-detected presence of at least one hosted-provider env var.
   * When false, the "Add provider" CTAs are hidden — a manually-added
   * row would have no key to authenticate with. The no-keys banner
   * still surfaces a manual link for Ollama / self-hosted cases.
   */
  hasAnyEnvKey?: boolean;
}

type StatusDot = 'green' | 'red' | 'grey' | 'testing';

interface ModelCountCache {
  count: number | null;
  fetchedAt: number;
}

// Module-level model count cache with 60s TTL
const modelCountCache = new Map<string, ModelCountCache>();
const MODEL_CACHE_TTL_MS = 60_000;

function getCachedModelCount(providerId: string): number | null | undefined {
  const cached = modelCountCache.get(providerId);
  if (!cached) return undefined;
  if (Date.now() - cached.fetchedAt > MODEL_CACHE_TTL_MS) {
    modelCountCache.delete(providerId);
    return undefined;
  }
  return cached.count;
}

interface ModelCountState {
  count: number | null;
  loading: boolean;
}

export function ProvidersList({ initialProviders, hasAnyEnvKey = true }: ProvidersListProps) {
  const router = useRouter();
  const readOnly = useSharedSettingsReadOnly();
  // English-only (#1450): the console stays English, catalogued so an app can reword the tenant.
  const tEn = useTranslations('englishOnly.orchestration.providers');
  const [providers, setProviders] = useState<ProviderRow[]>(initialProviders);

  // The server component (`app/admin/orchestration/providers/page.tsx`)
  // serves the initial list via `serverFetch`. If the parent route
  // gets revalidated (router.refresh), Next 16's data cache hands us
  // a fresh `initialProviders` prop. Mirror that into local state so
  // the grid actually updates without a full page reload.
  useEffect(() => {
    setProviders(initialProviders);
  }, [initialProviders]);
  const [modelCounts, setModelCounts] = useState<Record<string, ModelCountState>>({});
  // Hydrate from the localStorage test cache so the dot colour survives
  // navigation. Server components can't read localStorage so we seed
  // with `() => initialState` to read on first client render only.
  const [testedOk, setTestedOk] = useState<Record<string, boolean | null>>(() => {
    if (typeof window === 'undefined') return {};
    const seed: Record<string, boolean | null> = {};
    for (const p of initialProviders) {
      const cached = getCachedTestResult(p.id);
      if (cached) seed[p.id] = cached.ok;
    }
    return seed;
  });
  // Per-provider test result for the controlled `<ProviderTestButton>`.
  // Carries the failure message so the footer can render it in a
  // full-width row below the button row instead of cramming it into
  // the right-hand column. Hydrated from cache (success only — we don't
  // persist failure messages) so the green check survives navigation.
  const [testResults, setTestResults] = useState<Record<string, ProviderTestResult | null>>(() => {
    if (typeof window === 'undefined') return {};
    const seed: Record<string, ProviderTestResult | null> = {};
    for (const p of initialProviders) {
      const cached = getCachedTestResult(p.id);
      if (cached?.ok) seed[p.id] = { ok: true, modelCount: cached.modelCount };
    }
    return seed;
  });
  const [deleteTarget, setDeleteTarget] = useState<DeleteProviderTarget | null>(null);
  const [deleting, setDeleting] = useState(false);
  const deleteSave = useSaveFailure({
    fallback: "Couldn't deactivate this provider. Try again in a moment.",
    fields: NO_SERVER_FIELDS,
  });
  const { clear: clearDelete, report: reportDelete } = deleteSave;
  const [permanentTarget, setPermanentTarget] = useState<PermanentDeleteTarget | null>(null);
  const [permanentDeleting, setPermanentDeleting] = useState(false);
  const permanentSave = useSaveFailure({
    fallback: "Couldn't permanently delete this provider. Try again in a moment.",
    fields: NO_SERVER_FIELDS,
  });
  const { clear: clearPermanent, report: reportPermanent } = permanentSave;
  const [modelsDialogFor, setModelsDialogFor] = useState<ProviderRow | null>(null);
  const [resettingBreaker, setResettingBreaker] = useState<Record<string, boolean>>({});
  // Row actions (reactivate, breaker reset) report above the grid (§124).
  const listSave = useSaveFailure({
    fallback: "Couldn't update this provider. Try again in a moment.",
    fields: NO_SERVER_FIELDS,
  });
  const { clear: clearList, report: reportList } = listSave;
  const [testingInFlight, setTestingInFlight] = useState<Record<string, boolean>>({});

  // Lazy-fetch model counts for every visible provider after mount.
  // Uses module-level cache to avoid N+1 on every page navigation.
  // Inactive providers are skipped — `getProvider` rejects them with
  // `provider_disabled` server-side, which would otherwise spam the
  // logs with 503s for rows the operator has intentionally turned off.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      for (const p of providers) {
        if (modelCounts[p.id]) continue;
        if (!p.isActive) continue;

        // Check cache first
        const cached = getCachedModelCount(p.id);
        if (cached !== undefined) {
          setModelCounts((prev) => ({ ...prev, [p.id]: { count: cached, loading: false } }));
          continue;
        }

        setModelCounts((prev) => ({ ...prev, [p.id]: { count: null, loading: true } }));
        try {
          const response = await apiClient.get<{ models: ProviderModelInfo[] }>(
            API.ADMIN.ORCHESTRATION.providerModels(p.id)
          );
          if (cancelled) return;
          const count = response.models?.length ?? 0;
          modelCountCache.set(p.id, { count, fetchedAt: Date.now() });
          setModelCounts((prev) => ({
            ...prev,
            [p.id]: { count, loading: false },
          }));
        } catch {
          if (cancelled) return;
          modelCountCache.set(p.id, { count: null, fetchedAt: Date.now() });
          setModelCounts((prev) => ({ ...prev, [p.id]: { count: null, loading: false } }));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providers]);

  // Auto-test every provider on mount that doesn't already have a
  // cached result. The manual `Test connection` button hits the exact
  // same `/test` route, which delegates to `provider.testConnection()` —
  // for OpenAI-compatible providers that's a real `listModels` round-trip,
  // for Anthropic it's a `messages.create` ping with `max_tokens: 1`, and
  // for Voyage, which has no model list, one embedding of one word (§137
  // t-1056): Anthropic's and Voyage's are billed, a token or two, with no
  // cost-log row. Each is a valid connectivity probe for its vendor, so
  // firing this once on landing gives every card an honest dot without the
  // operator having to click through.
  //
  // Skip rules:
  //   - Inactive — `getProvider` rejects with `provider_disabled`, so a
  //     probe would always come back red and would clutter server logs
  //     with 503s for a row the operator has intentionally turned off.
  //   - No API key on a non-local provider — already shown red, would
  //     just produce a guaranteed `ok: false`.
  //   - Cached result exists — the localStorage cache (`provider-test-
  //     cache`, 10-min TTL) seeded `testedOk` at construction time.
  //   - Already in flight — guard against the effect re-running before
  //     the first round of requests resolves.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const targets = providers.filter(
        (p) =>
          p.isActive &&
          (p.apiKeyPresent || p.isLocal) &&
          testedOk[p.id] === undefined &&
          !testingInFlight[p.id]
      );
      if (targets.length === 0) return;

      setTestingInFlight((prev) => {
        const next = { ...prev };
        for (const p of targets) next[p.id] = true;
        return next;
      });
      // Clear any stale message from a previous failed run before the
      // new probe settles — a freshly-reactivated provider shouldn't
      // briefly flash the old error while the auto-probe is in flight.
      setTestResults((prev) => {
        const next = { ...prev };
        for (const p of targets) next[p.id] = null;
        return next;
      });

      // Bulk endpoint runs every requested test concurrently
      // server-side and returns one row per provider — replaces the
      // previous N+1 client-side fan-out (one POST per provider id).
      const FAILURE_MESSAGE = "Couldn't reach this provider. Check the server logs for details.";
      try {
        const response = await apiClient.post<{
          results: Array<{ id: string; ok: boolean; models?: string[] }>;
        }>(API.ADMIN.ORCHESTRATION.PROVIDERS_TEST_BULK, {
          body: { providerIds: targets.map((t) => t.id) },
        });
        if (cancelled) return;

        // Index by id so we can apply each row independently and
        // detect any target the server didn't return (e.g. it was
        // deleted between the list load and the bulk call).
        const byId = new Map(response.results.map((r) => [r.id, r]));
        for (const target of targets) {
          const row = byId.get(target.id);
          const ok = row?.ok ?? false;
          const modelCount = row?.models?.length ?? 0;
          setCachedTestResult(target.id, { ok, modelCount });
          setTestedOk((prev) => ({ ...prev, [target.id]: ok }));
          setTestResults((prev) => ({
            ...prev,
            [target.id]: ok ? { ok: true, modelCount } : { ok: false, message: FAILURE_MESSAGE },
          }));
        }
      } catch {
        if (cancelled) return;
        // Whole-batch failure (network error, 4xx/5xx) — mark every
        // target as failed so the UI doesn't leave them in the
        // "testing…" pulse forever.
        for (const target of targets) {
          setCachedTestResult(target.id, { ok: false, modelCount: 0 });
          setTestedOk((prev) => ({ ...prev, [target.id]: false }));
          setTestResults((prev) => ({
            ...prev,
            [target.id]: { ok: false, message: FAILURE_MESSAGE },
          }));
        }
      } finally {
        if (!cancelled) {
          setTestingInFlight((prev) => {
            const next = { ...prev };
            for (const target of targets) delete next[target.id];
            return next;
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // `testedOk` and `testingInFlight` are intentionally read but not
    // listed — re-running on every state update would cause a request
    // storm. The `providers` dependency captures the only change that
    // should trigger a fresh round.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providers]);

  const statusFor = useCallback(
    (p: ProviderRow): StatusDot => {
      const tested = testedOk[p.id];
      if (!p.apiKeyPresent && !p.isLocal) return 'red';
      if (tested === true) return 'green';
      if (tested === false) return 'red';
      if (testingInFlight[p.id]) return 'testing';
      return 'grey';
    },
    [testedOk, testingInFlight]
  );

  // Re-fetch the provider list and replace local state. Called by the
  // detection banner after a one-click "Configure" so the new provider
  // shows up in the grid without a full page reload.
  //
  // We do TWO things in tandem:
  //
  //   1. `cache: 'no-store'` on the immediate refetch so the browser /
  //      Next 16 fetch layer doesn't hand back a cached "no providers"
  //      response that pre-dates the just-created row.
  //
  //   2. `router.refresh()` so Next's server-component data cache for
  //      this route is invalidated and a future navigation reads fresh
  //      `initialProviders`. Without this, navigating away and back
  //      could still show the stale empty state.
  const refreshProviders = useCallback(async () => {
    try {
      const res = await fetch(`${API.ADMIN.ORCHESTRATION.PROVIDERS}?page=1&limit=50`, {
        credentials: 'include',
        cache: 'no-store',
      });
      if (!res.ok) return;
      // Validate the envelope shape — `apiClient.get()` would do this
      // for us, but we need cache: 'no-store' on this specific path
      // (post-create refetch) so we go through raw fetch and own the
      // parse. The row contents are owned by the admin endpoint and
      // already typed there; this check guards the network seam.
      const json: unknown = await res.json();
      const parsed = refreshResponseSchema.safeParse(json);
      if (!parsed.success) return;
      // Zod has now validated every field this component depends on; the
      // cast just narrows from the schema's inferred type (with optional
      // passthrough extras) to the local `ProviderRow` interface, which
      // is the same shape with stricter `metadata: Json` typing.
      setProviders(parsed.data.data as ProviderRow[]);
    } catch {
      // Silent — the banner already showed any error from the create call.
    } finally {
      router.refresh();
    }
  }, [router]);

  const confirmDelete = useCallback(async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    clearDelete();
    try {
      await apiClient.delete(API.ADMIN.ORCHESTRATION.providerById(deleteTarget.id));
      // Soft-delete flips isActive=false; clear the cached test result
      // so the row's dot doesn't keep showing green after deactivation.
      clearCachedTestResult(deleteTarget.id);
      setTestedOk((prev) => {
        const next = { ...prev };
        delete next[deleteTarget.id];
        return next;
      });
      setTestResults((prev) => {
        const next = { ...prev };
        delete next[deleteTarget.id];
        return next;
      });
      setProviders((prev) =>
        prev.map((p) => (p.id === deleteTarget.id ? { ...p, isActive: false } : p))
      );
      setDeleteTarget(null);
    } catch (err) {
      reportDelete(err);
    } finally {
      setDeleting(false);
    }
  }, [deleteTarget, clearDelete, reportDelete]);

  const confirmPermanentDelete = useCallback(async () => {
    if (!permanentTarget) return;
    setPermanentDeleting(true);
    clearPermanent();
    try {
      // Hits the same DELETE /providers/:id route with ?permanent=true.
      // The server returns 409 with a clear message if any agent or
      // cost-log row still references the slug; that message gets
      // surfaced verbatim in the dialog so the operator knows what to
      // re-point first.
      await apiClient.delete(
        `${API.ADMIN.ORCHESTRATION.providerById(permanentTarget.id)}?permanent=true`
      );
      clearCachedTestResult(permanentTarget.id);
      setTestedOk((prev) => {
        const next = { ...prev };
        delete next[permanentTarget.id];
        return next;
      });
      setTestResults((prev) => {
        const next = { ...prev };
        delete next[permanentTarget.id];
        return next;
      });
      // Drop the row from local state — the server actually deleted it.
      setProviders((prev) => prev.filter((p) => p.id !== permanentTarget.id));
      setPermanentTarget(null);
    } catch (err) {
      reportPermanent(err);
    } finally {
      setPermanentDeleting(false);
    }
  }, [permanentTarget, clearPermanent, reportPermanent]);

  const handleReactivate = useCallback(
    async ({ id: providerId, name }: ProviderRow) => {
      clearList();
      try {
        await apiClient.patch(API.ADMIN.ORCHESTRATION.providerById(providerId), {
          body: { isActive: true },
        });
        // Reactivation could mean the operator changed env vars / base
        // URL since the last test ran — invalidate so the dot defaults to
        // grey until they retest. Also clear the controlled `testResults`
        // entry so any old failure message disappears immediately, and the
        // auto-probe `useEffect` re-fires (filter checks `testedOk[id] ===
        // undefined`).
        clearCachedTestResult(providerId);
        setTestedOk((prev) => {
          const next = { ...prev };
          delete next[providerId];
          return next;
        });
        setTestResults((prev) => {
          const next = { ...prev };
          delete next[providerId];
          return next;
        });
        setProviders((prev) =>
          prev.map((p) => (p.id === providerId ? { ...p, isActive: true } : p))
        );
      } catch (err) {
        // Reported above the grid, so it names the provider.
        reportList(err, `Couldn't reactivate "${name}"`);
      }
    },
    [clearList, reportList]
  );

  const handleResetBreaker = useCallback(
    async ({ id: providerId, name }: ProviderRow) => {
      setResettingBreaker((prev) => ({ ...prev, [providerId]: true }));
      clearList();
      try {
        await apiClient.post(API.ADMIN.ORCHESTRATION.providerHealth(providerId), {});
        // Breaker reset means recent failures have been forgiven —
        // invalidate the cached test result so the operator runs a fresh
        // check rather than trusting an old "tested OK" from before the
        // failures. Clear the controlled result so the old failure
        // message vanishes when the auto-probe re-fires.
        clearCachedTestResult(providerId);
        setTestedOk((prev) => {
          const next = { ...prev };
          delete next[providerId];
          return next;
        });
        setTestResults((prev) => {
          const next = { ...prev };
          delete next[providerId];
          return next;
        });
        setProviders((prev) =>
          prev.map((p) =>
            p.id === providerId
              ? { ...p, circuitBreaker: { state: 'closed', failureCount: 0, openedAt: null } }
              : p
          )
        );
      } catch (err) {
        reportList(err, `Couldn't reset the circuit breaker on "${name}"`);
      } finally {
        setResettingBreaker((prev) => ({ ...prev, [providerId]: false }));
      }
    },
    [clearList, reportList]
  );

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-muted-foreground text-sm">
          {providers.length} provider{providers.length === 1 ? '' : 's'} configured
        </p>
        {hasAnyEnvKey && !readOnly && (
          <Button asChild>
            <Link href="/admin/orchestration/providers/new">
              <Plus className="mr-2 h-4 w-4" />
              Add provider
            </Link>
          </Button>
        )}
      </div>

      <ProviderDetectionsBanner
        onProviderCreated={() => {
          void refreshProviders();
        }}
        showNoKeysWarning={providers.length === 0}
      />

      <SaveError failure={listSave.failure} />

      {providers.length === 0 ? (
        <div className="rounded-md border border-dashed py-12 text-center">
          <p className="text-muted-foreground text-sm">
            {readOnly
              ? tEn('readOnlyEmpty')
              : hasAnyEnvKey
                ? 'No providers configured yet.'
                : 'No providers configured. Add an LLM API key to your .env and restart the server to get started.'}
          </p>
          {hasAnyEnvKey && !readOnly && (
            <Button asChild className="mt-4">
              <Link href="/admin/orchestration/providers/new">
                <Plus className="mr-2 h-4 w-4" />
                Add your first provider
              </Link>
            </Button>
          )}
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {providers.map((p) => {
            const status = statusFor(p);
            const dotClass =
              status === 'green'
                ? 'bg-green-500'
                : status === 'red'
                  ? 'bg-red-500'
                  : status === 'testing'
                    ? 'bg-blue-500 animate-pulse'
                    : 'bg-muted-foreground/40';
            const statusLabel =
              status === 'green'
                ? 'Connected'
                : status === 'red'
                  ? !p.apiKeyPresent && !p.isLocal
                    ? 'Key missing'
                    : 'Test failed'
                  : status === 'testing'
                    ? 'Testing…'
                    : 'Not tested';
            const mc = modelCounts[p.id];
            const breakerState = p.circuitBreaker?.state ?? 'closed';

            return (
              <div key={p.id} className="bg-card flex flex-col rounded-lg border shadow-sm">
                {/* ── Header: name + badges + menu ── */}
                <div className="flex items-start gap-2 p-4 pb-0">
                  <div className="min-w-0 flex-1">
                    <h3 className="truncate font-semibold">{p.name}</h3>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      {p.isLocal && (
                        <Badge
                          variant="outline"
                          className="text-[10px]"
                          title="Runs locally (e.g. Ollama) — no API key needed, zero cost"
                        >
                          Local
                        </Badge>
                      )}
                      {p.trustedForConfidential && !p.isLocal && (
                        <Badge
                          variant="outline"
                          className="text-[10px]"
                          title="Trusted with confidential content: an agent whose confidential-content policy is “trusted or local providers only” may send it here"
                        >
                          Trusted
                        </Badge>
                      )}
                      {!p.isActive && (
                        <Badge
                          variant="outline"
                          className="border-amber-300 bg-amber-50 text-[10px] text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
                        >
                          Inactive
                        </Badge>
                      )}
                    </div>
                  </div>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0">
                        <MoreHorizontal className="h-4 w-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem asChild>
                        <Link href={`/admin/orchestration/providers/${p.id}`}>
                          {readOnly ? (
                            <>
                              <Eye className="mr-2 h-4 w-4" /> View
                            </>
                          ) : (
                            <>
                              <Pencil className="mr-2 h-4 w-4" /> Edit
                            </>
                          )}
                        </Link>
                      </DropdownMenuItem>
                      {!p.isActive && !readOnly && (
                        <DropdownMenuItem onSelect={() => void handleReactivate(p)}>
                          <Power className="mr-2 h-4 w-4" /> Reactivate
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuItem onSelect={() => setModelsDialogFor(p)}>
                        <Cpu className="mr-2 h-4 w-4" /> View models
                      </DropdownMenuItem>
                      {p.isActive && !readOnly && (
                        <DropdownMenuItem
                          onSelect={() => setDeleteTarget({ id: p.id, name: p.name, slug: p.slug })}
                        >
                          <PowerOff className="mr-2 h-4 w-4" /> Deactivate
                        </DropdownMenuItem>
                      )}
                      {!readOnly && (
                        <DropdownMenuItem
                          className="text-destructive"
                          onSelect={() =>
                            setPermanentTarget({ id: p.id, name: p.name, slug: p.slug })
                          }
                        >
                          <Trash2 className="mr-2 h-4 w-4" /> Delete permanently
                        </DropdownMenuItem>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>

                {/* ── Meta details ── */}
                <div className="text-muted-foreground space-y-1 px-4 pt-2 pb-3 text-xs">
                  <p className="truncate font-mono">{p.slug}</p>
                  {p.baseUrl && <p className="truncate">{p.baseUrl}</p>}
                  <p>
                    {mc?.loading
                      ? 'Loading models…'
                      : mc && mc.count !== null
                        ? `${mc.count} model${mc.count === 1 ? '' : 's'} available`
                        : '—'}
                  </p>
                </div>

                {/* ── Circuit breaker warning ── */}
                {breakerState !== 'closed' && (
                  <div
                    className={`mx-4 mb-3 flex items-center justify-between rounded-md border px-3 py-2 text-xs ${
                      breakerState === 'open'
                        ? 'border-orange-200 bg-orange-50 text-orange-800 dark:border-orange-900 dark:bg-orange-950/40 dark:text-orange-200'
                        : 'border-yellow-200 bg-yellow-50 text-yellow-800 dark:border-yellow-900 dark:bg-yellow-950/40 dark:text-yellow-200'
                    }`}
                  >
                    <span className="flex items-center gap-1.5">
                      <AlertTriangle className="h-3.5 w-3.5" />
                      {breakerState === 'open' ? 'Circuit open' : 'Circuit half-open'}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-xs"
                      disabled={resettingBreaker[p.id]}
                      onClick={() => void handleResetBreaker(p)}
                    >
                      <RotateCcw className="mr-1 h-3 w-3" />
                      Reset
                    </Button>
                  </div>
                )}

                {/* ── Warning: missing API key ── */}
                {!p.apiKeyPresent && !p.isLocal && (
                  <div className="mx-4 mt-auto mb-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
                    <p className="font-medium">API key not found</p>
                    <p className="mt-0.5">
                      This provider expects a server environment variable called{' '}
                      <code className="rounded bg-red-100 px-1 font-mono dark:bg-red-900/40">
                        {p.apiKeyEnvVar ?? '(not set)'}
                      </code>
                      . Ask your server admin or hosting provider to add it — the app reads it at
                      startup so no secrets are stored in the database.
                    </p>
                  </div>
                )}

                {/* ── Footer: status + test (+ optional full-width message row) ── */}
                <div
                  className={`${p.apiKeyPresent || p.isLocal ? 'mt-auto' : ''} flex flex-col gap-2 border-t px-4 py-3`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`inline-block h-2 w-2 shrink-0 rounded-full ${dotClass}`}
                        aria-hidden="true"
                      />
                      <span className="text-muted-foreground text-xs">{statusLabel}</span>
                    </div>
                    <ProviderTestButton
                      providerId={p.id}
                      // Controlled mode — `testResults[p.id]` is the source of
                      // truth for what icon/state the button displays. Lets the
                      // mount-time auto-probe and the reactivate / breaker-reset
                      // flows clear the stale red X without remounting.
                      result={testResults[p.id] ?? null}
                      onResult={(r) => {
                        setTestedOk((prev) => ({ ...prev, [p.id]: r.ok }));
                        setTestResults((prev) => ({ ...prev, [p.id]: r }));
                      }}
                      onTestStart={() => {
                        // Clear the stale message before the new test settles
                        // so a re-run from a previous failure doesn't briefly
                        // show the old red row while in flight.
                        setTestResults((prev) => {
                          const next = { ...prev };
                          next[p.id] = null;
                          return next;
                        });
                      }}
                      // Suppress the inline message — we render it full-width
                      // below so long sentences ("Couldn't reach this provider…
                      // Check the server logs for details.") have room.
                      inlineMessage={false}
                    />
                  </div>
                  {(() => {
                    const r = testResults[p.id];
                    return r && !r.ok ? <p className="text-xs text-red-600">{r.message}</p> : null;
                  })()}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <DeleteProviderDialog
        target={deleteTarget}
        failure={deleteSave.failure}
        clearFailure={clearDelete}
        isDeleting={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void confirmDelete()}
      />

      <PermanentDeleteProviderDialog
        target={permanentTarget}
        failure={permanentSave.failure}
        clearFailure={clearPermanent}
        isDeleting={permanentDeleting}
        onCancel={() => setPermanentTarget(null)}
        onConfirm={() => void confirmPermanentDelete()}
      />

      <Dialog
        open={!!modelsDialogFor}
        onOpenChange={(open) => {
          if (!open) setModelsDialogFor(null);
        }}
      >
        <DialogContent className="flex max-h-[85vh] max-w-6xl flex-col gap-4">
          <DialogHeader>
            <DialogTitle>
              {modelsDialogFor ? `Model catalogue — ${modelsDialogFor.name}` : 'Model catalogue'}
            </DialogTitle>
          </DialogHeader>
          {modelsDialogFor && (
            // One scroll region for the whole panel — the table's sticky
            // header keeps column labels visible while the body scrolls,
            // and the search/filter row scrolls with everything else
            // rather than being pinned, per UI feedback.
            <div className="min-h-0 flex-1 overflow-y-auto pr-1">
              <ProviderModelsPanel
                providerId={modelsDialogFor.id}
                providerName={modelsDialogFor.name}
                isLocal={modelsDialogFor.isLocal}
                apiKeyPresent={modelsDialogFor.apiKeyPresent}
              />
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
