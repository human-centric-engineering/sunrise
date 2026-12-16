import type { Metadata } from 'next';

import type { ProviderRow } from '@/components/admin/orchestration/providers-list';
import type { ModelRow } from '@/components/admin/orchestration/provider-models-matrix';
import { ProvidersTabs } from '@/components/admin/orchestration/providers-tabs';
import { SharedSettingsReadOnlyNotice } from '@/components/admin/shared-settings-access';
import { API } from '@/lib/api/endpoints';
import { loadServerData, requireServerData } from '@/lib/api/server-load';
import { KNOWN_PROVIDERS, detectApiKeyEnvVar } from '@/lib/orchestration/llm/known-providers';
import { PageHeader } from '@/components/admin/page-parts/page-header';

export const metadata: Metadata = {
  title: 'Providers · AI Orchestration',
  description: 'LLM provider configurations, model matrix, and selection heuristic.',
};

/**
 * The providers are what this page exists to show, and feed the default
 * Configuration tab, so a failed load throws to the admin error boundary
 * rather than rendering an empty provider list (#518).
 */
async function getProviders(): Promise<ProviderRow[]> {
  const { data } = await requireServerData<ProviderRow[]>(
    `${API.ADMIN.ORCHESTRATION.PROVIDERS}?page=1&limit=50`
  );
  return data;
}

/**
 * The Model Matrix tab's rows. `null` when they can't be loaded (logged by
 * `loadServerData`): that tab shows a "Couldn't load" notice and the
 * Configuration tab still works.
 */
async function getModels(): Promise<ModelRow[] | null> {
  const result = await loadServerData<ModelRow[]>(
    `${API.ADMIN.ORCHESTRATION.PROVIDER_MODELS}?page=1&limit=100&isActive=true`
  );
  return result.ok ? result.data : null;
}

export default async function ProvidersListPage() {
  const [providers, models] = await Promise.all([getProviders(), getModels()]);

  // Server-side env scan. Hide the "Add provider" CTAs when no hosted
  // provider has a matching env var, since the resulting config row
  // can't authenticate at runtime — operators are pushed back to the
  // amber banner's "set env var and restart" guidance instead. Ollama
  // (isLocal) doesn't count; if the operator wants to add it they can
  // still use the manual link in the banner.
  const hasAnyEnvKey = KNOWN_PROVIDERS.filter((p) => !p.isLocal).some(
    (p) => detectApiKeyEnvVar(p) !== null
  );

  return (
    <div className="space-y-6">
      <PageHeader
        description={<>LLM backend configuration and per-model analysis matrix.</>}
        help={{
          title: 'What are providers?',
          contentClassName: 'w-96 max-h-80 overflow-y-auto',
          body: (
            <>
              <p>
                A provider is an LLM backend — Anthropic (Claude), OpenAI, a local Ollama instance,
                or any OpenAI-compatible API. It stores the base URL and model catalogue. API keys
                are referenced by environment variable name, never displayed in the UI.
              </p>
              <p className="text-foreground mt-2 font-medium">Configuration tab</p>
              <p>
                See configured providers, check API-key status, browse available models, and add new
                backends.
              </p>
              <p className="text-foreground mt-2 font-medium">Model Matrix tab</p>
              <p>
                Per-model analysis of every LLM and embedding model in the landscape — tier
                classification, capabilities, and selection heuristic.
              </p>
            </>
          ),
        }}
      />

      <SharedSettingsReadOnlyNotice />

      <ProvidersTabs
        initialProviders={providers}
        initialModels={models}
        hasAnyEnvKey={hasAnyEnvKey}
      />
    </div>
  );
}
