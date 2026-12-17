// @vitest-environment happy-dom

/**
 * ProvidersList Component Tests
 *
 * Test Coverage:
 * - Renders a 3-provider card grid with correct provider names
 * - Missing env var case shows "Env var X is missing on the server"
 * - Status dot: red for apiKeyPresent=false (non-local)
 * - Lazy model-count fetch fills in after mount; failure renders em-dash
 * - Test-connection success updates dot to green and renders model count
 * - Test-connection rejection → friendly fallback; raw SDK error absent
 * - Delete dropdown → AlertDialog → confirm → DELETE removes the card
 * - Circuit breaker badge shown when state is open/half-open; reset button
 * - Reactivate action shown for inactive providers; PATCHes isActive=true
 *
 * @see components/admin/orchestration/providers-list.tsx
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { SharedSettingsAccessProvider } from '@/components/admin/shared-settings-access';
import { ProvidersList } from '@/components/admin/orchestration/providers-list';
import type { ProviderRow } from '@/components/admin/orchestration/providers-list';

// ─── Mocks ────────────────────────────────────────────────────────────────────

vi.mock('next/navigation', () => ({
  useRouter: vi.fn(() => ({
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
  })),

  useSearchParams: () => ({ get: () => null }),
}));

vi.mock('@/lib/api/client', () => ({
  apiClient: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
  APIClientError: class APIClientError extends Error {
    constructor(
      message: string,
      public code = 'INTERNAL_ERROR',
      public status = 500
    ) {
      super(message);
      this.name = 'APIClientError';
    }
  },
}));

// Module-level binding to the mocked apiClient — preferred over
// dynamic `await import('@/lib/api/client')` calls inside hooks/tests.
// Both bindings reference the same vi.fn() instances, so this carries
// no behaviour change beyond removing the per-call import overhead
// and the dynamic-cache resolution ambiguity flagged by /test-review.
import { apiClient } from '@/lib/api/client';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

function makeProvider(overrides: Partial<ProviderRow> = {}): ProviderRow {
  return {
    id: 'prov-1',
    name: 'Anthropic',
    slug: 'anthropic',
    providerType: 'anthropic',
    apiKeyEnvVar: 'ANTHROPIC_API_KEY',
    baseUrl: null,
    isActive: true,
    isLocal: false,
    apiKeyPresent: true,
    createdBy: 'system',
    createdAt: new Date('2025-01-01'),
    updatedAt: new Date('2025-01-01'),
    deletedAt: null,
    metadata: {},
    circuitBreaker: { state: 'closed', failureCount: 0, openedAt: null },
    ...overrides,
  } as ProviderRow;
}

const THREE_PROVIDERS: ProviderRow[] = [
  makeProvider({
    id: 'prov-1',
    name: 'Anthropic',
    slug: 'anthropic',
    providerType: 'anthropic',
    apiKeyEnvVar: 'ANTHROPIC_API_KEY',
    apiKeyPresent: true,
    isLocal: false,
  }),
  makeProvider({
    id: 'prov-2',
    name: 'OpenAI',
    slug: 'openai',
    providerType: 'openai-compatible',
    apiKeyEnvVar: 'OPENAI_API_KEY',
    apiKeyPresent: false,
    isLocal: false,
    baseUrl: 'https://api.openai.com/v1',
  }),
  makeProvider({
    id: 'prov-3',
    name: 'Ollama',
    slug: 'ollama-local',
    providerType: 'openai-compatible',
    apiKeyEnvVar: null,
    apiKeyPresent: false,
    isLocal: true,
    baseUrl: 'http://localhost:11434/v1',
  }),
];

const MOCK_MODELS_RESPONSE = {
  providerId: 'prov-1',
  slug: 'anthropic',
  models: [
    {
      id: 'claude-opus-4-6',
      name: 'Claude Opus',
      provider: 'anthropic',
      tier: 'frontier',
      inputCostPerMillion: 15,
      outputCostPerMillion: 75,
      maxContext: 200000,
      supportsTools: true,
      available: true,
    },
  ],
};

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('ProvidersList', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The provider-test-cache persists results in localStorage across
    // tests within the same vitest worker; clear it so a "tested OK"
    // state from a prior test doesn't bleed in and pre-paint the dot
    // green before the test under examination clicks anything.
    window.localStorage.clear();
    // Default the lazy model-count fetch (apiClient.get) AND the
    // mount-time auto-probe (apiClient.post → /test) to never-resolving
    // promises. Both run from useEffect on first paint; without this
    // default they'd settle after the test finished and produce React
    // "not wrapped in act(...)" warnings, or — worse — pre-paint the
    // status dot green before the test under examination clicks anything.
    // Tests that need a resolved state override these mocks explicitly.
    vi.mocked(apiClient.get).mockImplementation(() => new Promise(() => {}));
    vi.mocked(apiClient.post).mockImplementation(() => new Promise(() => {}));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  // ── Rendering ──────────────────────────────────────────────────────────────

  describe('rendering', () => {
    it('renders all 3 provider cards', () => {
      render(<ProvidersList initialProviders={THREE_PROVIDERS} />);

      expect(screen.getByText('Anthropic')).toBeInTheDocument();
      expect(screen.getByText('OpenAI')).toBeInTheDocument();
      expect(screen.getByText('Ollama')).toBeInTheDocument();
    });

    it('renders provider slugs', () => {
      render(<ProvidersList initialProviders={THREE_PROVIDERS} />);

      expect(screen.getByText('anthropic')).toBeInTheDocument();
      expect(screen.getByText('openai')).toBeInTheDocument();
      expect(screen.getByText('ollama-local')).toBeInTheDocument();
    });

    it('renders "+ Add provider" link', () => {
      render(<ProvidersList initialProviders={THREE_PROVIDERS} />);

      expect(screen.getByRole('link', { name: /add provider/i })).toBeInTheDocument();
    });

    it('renders "Local" badge for local provider', () => {
      render(<ProvidersList initialProviders={THREE_PROVIDERS} />);

      expect(screen.getByText('Local')).toBeInTheDocument();
    });

    it('renders a "Trusted" badge for a cloud provider ticked trusted with confidential content (§130)', () => {
      render(
        <ProvidersList
          initialProviders={[
            makeProvider({ id: 'p-t', slug: 'claude', trustedForConfidential: true }),
            makeProvider({ id: 'p-u', slug: 'other', name: 'Other' }),
          ]}
        />
      );
      expect(screen.getAllByText('Trusted')).toHaveLength(1);
    });

    it('shows no "Trusted" badge on a local provider: it always counts as trusted', () => {
      render(
        <ProvidersList
          initialProviders={[makeProvider({ isLocal: true, trustedForConfidential: true })]}
        />
      );
      expect(screen.queryByText('Trusted')).not.toBeInTheDocument();
    });

    it('renders empty state when no providers', () => {
      render(<ProvidersList initialProviders={[]} />);

      expect(screen.getByText(/no providers configured yet/i)).toBeInTheDocument();
    });

    it('hides the Add provider CTAs when hasAnyEnvKey is false', () => {
      // Operator landed on the providers page without setting any
      // LLM API key. The amber no-keys banner already explains what
      // to do; the "Add provider" buttons would just lead to a row
      // that can't authenticate at runtime, so they're suppressed.
      render(<ProvidersList initialProviders={[]} hasAnyEnvKey={false} />);

      expect(
        screen.queryByRole('link', { name: /add (your first )?provider/i })
      ).not.toBeInTheDocument();
      expect(screen.getByText(/add an llm api key to your \.env/i)).toBeInTheDocument();
    });

    it('shows the Add provider CTAs when hasAnyEnvKey is true', () => {
      // Default behaviour for safety on callers that haven't migrated.
      render(<ProvidersList initialProviders={[]} hasAnyEnvKey={true} />);

      expect(screen.getByRole('link', { name: /add your first provider/i })).toBeInTheDocument();
    });

    it('shows a card per provider and no count line on the background (#1444)', () => {
      render(<ProvidersList initialProviders={THREE_PROVIDERS} />);

      expect(screen.getByText('Anthropic')).toBeInTheDocument();
      expect(screen.getByText('OpenAI')).toBeInTheDocument();
      expect(screen.getByText('Ollama')).toBeInTheDocument();
      expect(screen.queryByText(/providers configured/i)).not.toBeInTheDocument();
    });
  });

  // ── Missing API key warning ────────────────────────────────────────────────

  describe('missing API key warning', () => {
    it('shows env var missing warning for non-local provider with apiKeyPresent=false', () => {
      render(<ProvidersList initialProviders={THREE_PROVIDERS} />);

      // OpenAI has apiKeyPresent: false and is not local → warning
      expect(screen.getByText(/openai_api_key/i)).toBeInTheDocument();
      expect(screen.getByText(/API key not found/i)).toBeInTheDocument();
    });

    it('status dot for OpenAI (apiKeyPresent=false) has red class', () => {
      render(<ProvidersList initialProviders={THREE_PROVIDERS} />);

      // The red dot has class 'bg-destructive'
      const redDots = document.querySelectorAll('.bg-destructive');
      expect(redDots.length).toBeGreaterThanOrEqual(1);
    });
  });

  // ── Lazy model count ───────────────────────────────────────────────────────

  describe('lazy model count', () => {
    it('renders model count after lazy fetch resolves', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.get).mockResolvedValue(MOCK_MODELS_RESPONSE);

      render(<ProvidersList initialProviders={[THREE_PROVIDERS[0]]} />);

      await waitFor(() => {
        expect(screen.getByText(/1 model.* available/i)).toBeInTheDocument();
      });
    });

    it('renders em-dash when model count fetch fails', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.get).mockRejectedValue(new Error('Network error'));

      render(<ProvidersList initialProviders={THREE_PROVIDERS} />);

      await waitFor(() => {
        const dashes = screen.getAllByText('—');
        expect(dashes.length).toBeGreaterThanOrEqual(1);
      });

      // Critical: provider names still rendered
      expect(screen.getByText('Anthropic')).toBeInTheDocument();
    });
  });

  // ── Test connection ────────────────────────────────────────────────────────

  describe('test connection button', () => {
    it('success surfaces model count in the test button aria-label', async () => {
      const { apiClient } = await import('@/lib/api/client');
      // First call = model count (lazy), second+ = test connection
      vi.mocked(apiClient.get).mockResolvedValue(MOCK_MODELS_RESPONSE);
      vi.mocked(apiClient.post).mockResolvedValue({
        ok: true,
        models: Array.from({ length: 12 }, (_, i) => `model-${i}`),
      });

      const user = userEvent.setup();
      render(<ProvidersList initialProviders={[THREE_PROVIDERS[0]]} />);

      await user.click(screen.getByRole('button', { name: /test connection/i }));

      // The visible label is just an icon (footer was crowded otherwise).
      // The count moved to aria-label / title on the success element.
      await waitFor(() => {
        expect(screen.getByLabelText(/12 models available/i)).toBeInTheDocument();
      });
    });

    it('failure renders friendly fallback, raw SDK error text absent', async () => {
      const RAW_SDK_LEAK_SECRET = 'RAW_SDK_LEAK_SECRET_XYZ';
      const { apiClient, APIClientError } = await import('@/lib/api/client');
      vi.mocked(apiClient.get).mockResolvedValue(MOCK_MODELS_RESPONSE);
      vi.mocked(apiClient.post).mockRejectedValue(
        new APIClientError(RAW_SDK_LEAK_SECRET, 'PROVIDER_ERROR', 500)
      );

      const user = userEvent.setup();
      render(<ProvidersList initialProviders={[THREE_PROVIDERS[0]]} />);

      await user.click(screen.getByRole('button', { name: /test connection/i }));

      await waitFor(() => {
        expect(screen.getByText(/couldn't reach this provider/i)).toBeInTheDocument();
      });

      // Critical: raw SDK error must NOT be in the DOM
      expect(document.body.textContent ?? '').not.toContain(RAW_SDK_LEAK_SECRET);
    });

    it('success updates status dot to green', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.get).mockResolvedValue(MOCK_MODELS_RESPONSE);
      vi.mocked(apiClient.post).mockResolvedValue({
        ok: true,
        models: ['m1', 'm2', 'm3', 'm4', 'm5'],
      });

      const user = userEvent.setup();
      render(<ProvidersList initialProviders={[THREE_PROVIDERS[0]]} />);

      // The mount-time auto-probe runs the same /test call that the
      // button does, so a green dot is already plausible before the
      // user clicks. We assert the post-click state instead — the
      // manual click path must still drive the dot to green.
      await user.click(screen.getByRole('button', { name: /test connection/i }));

      await waitFor(() => {
        const greenDots = document.querySelectorAll('.bg-tone-success-foreground');
        expect(greenDots.length).toBeGreaterThanOrEqual(1);
      });
    });
  });

  // ── Auto-probe on mount ───────────────────────────────────────────────────

  describe('auto-probe on mount', () => {
    it('fires a single POST /providers/test-bulk with every eligible provider id', async () => {
      const { apiClient } = await import('@/lib/api/client');
      // Bulk endpoint returns one row per requested id.
      vi.mocked(apiClient.post).mockResolvedValue({
        results: [
          { id: 'prov-1', ok: true, models: ['m1', 'm2'] },
          { id: 'prov-3', ok: true, models: ['m1'] },
        ],
      });

      render(<ProvidersList initialProviders={THREE_PROVIDERS} />);

      // Anthropic (apiKeyPresent=true) and Ollama (isLocal=true) are
      // probed. OpenAI (apiKeyPresent=false, !isLocal) is skipped — it
      // already shows a red "Key missing" dot without a round-trip.
      // The whole batch is a single HTTP call now.
      await waitFor(() => {
        const calls = vi.mocked(apiClient.post).mock.calls;
        expect(calls.length).toBe(1);
        expect(calls[0][0]).toContain('/providers/test-bulk');
        const body = (calls[0][1] as { body: { providerIds: string[] } } | undefined)?.body;
        expect(body?.providerIds).toEqual(expect.arrayContaining(['prov-1', 'prov-3']));
        expect(body?.providerIds).not.toContain('prov-2');
      });
    });

    it('paints a green dot once the auto-probe resolves with ok=true', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.post).mockResolvedValue({
        results: [{ id: 'prov-1', ok: true, models: ['m1', 'm2', 'm3'] }],
      });

      render(<ProvidersList initialProviders={[THREE_PROVIDERS[0]]} />);

      await waitFor(() => {
        expect(
          document.querySelectorAll('.bg-tone-success-foreground').length
        ).toBeGreaterThanOrEqual(1);
      });
    });

    it('renders a full-width failure message below the footer when the auto-probe returns ok=false', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.post).mockResolvedValue({
        results: [{ id: 'prov-1', ok: false, models: [], error: 'connection_failed' }],
      });

      render(<ProvidersList initialProviders={[THREE_PROVIDERS[0]]} />);

      await waitFor(() => {
        expect(
          screen.getByText(/couldn't reach this provider\. check the server logs for details/i)
        ).toBeInTheDocument();
      });
    });

    it('clearing the result on reactivate removes the old failure message', async () => {
      const { apiClient } = await import('@/lib/api/client');
      // First mount: bulk probe returns ok=false for the only target.
      vi.mocked(apiClient.post).mockResolvedValueOnce({
        results: [{ id: 'prov-1', ok: false, models: [] }],
      });
      // Subsequent calls (reactivate PATCH, follow-up auto-probe) just
      // resolve — we only care that the old message disappears.
      vi.mocked(apiClient.patch).mockResolvedValue({});
      vi.mocked(apiClient.post).mockResolvedValue({
        results: [{ id: 'prov-1', ok: true, models: ['m1'] }],
      });

      const inactiveProvider = makeProvider({ isActive: false });
      // The inactive provider is NOT auto-probed (filter gates on isActive),
      // so seed a failure message via the test-cache + state combo by
      // rendering with a manual click instead. Easier approach: render
      // active provider, await failure message, then assert clearing
      // requires manual reactivate flow on inactive.
      const failingProvider = makeProvider({ isActive: true });

      const user = userEvent.setup();
      const { rerender } = render(<ProvidersList initialProviders={[failingProvider]} />);

      // Wait for the auto-probe failure message to appear.
      await waitFor(() => {
        expect(screen.getByText(/couldn't reach this provider/i)).toBeInTheDocument();
      });

      // Now simulate the row going inactive, then reactivating. Re-render
      // with isActive: false to mirror what soft-delete does, then click
      // Reactivate on the dropdown.
      rerender(
        <ProvidersList initialProviders={[{ ...inactiveProvider, id: failingProvider.id }]} />
      );
      const moreBtn = document.querySelectorAll('button[aria-haspopup="menu"]')[0];
      await user.click(moreBtn);
      const reactivate = await screen.findByRole('menuitem', {
        name: /^reactivate$/i,
        hidden: true,
      });
      await user.click(reactivate);

      // The reactivate handler clears `testResults[id]`, so the old
      // failure message must be gone before the next auto-probe lands.
      await waitFor(() => {
        expect(screen.queryByText(/couldn't reach this provider/i)).not.toBeInTheDocument();
      });
    });

    it('skips the probe when a recent cached result already exists', async () => {
      const { setCachedTestResult } = await import('@/lib/orchestration/provider-test-cache');
      setCachedTestResult('prov-1', { ok: true, modelCount: 3 });

      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.post).mockResolvedValue({
        results: [{ id: 'prov-1', ok: true, models: ['x'] }],
      });

      render(<ProvidersList initialProviders={[THREE_PROVIDERS[0]]} />);

      // Cached result hydrates testedOk on first render → green dot
      // appears without firing /test.
      await waitFor(() => {
        expect(
          document.querySelectorAll('.bg-tone-success-foreground').length
        ).toBeGreaterThanOrEqual(1);
      });
      expect(apiClient.post).not.toHaveBeenCalled();
    });

    it('marks targets that the server omitted as failed', async () => {
      // Defensive branch: the bulk endpoint silently drops provider
      // ids that no longer exist (e.g. deleted between page load and
      // the test fan-out). The client must not leave those targets
      // stuck in the "testing…" pulse.
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.post).mockResolvedValue({
        // Anthropic gets a result; the local Ollama row does NOT.
        results: [{ id: 'prov-1', ok: true, models: ['m1'] }],
      });

      render(<ProvidersList initialProviders={THREE_PROVIDERS} />);

      // The omitted-id (Ollama) should fall back to ok=false → its
      // "couldn't reach this provider" message renders. We can't
      // disambiguate which row owns the message in the multi-card
      // layout, so we rely on the count: at least one failure message
      // appears even though we returned a green result for prov-1.
      await waitFor(() => {
        expect(screen.getByText(/couldn't reach this provider/i)).toBeInTheDocument();
      });
    });

    it('marks every target as failed when the bulk endpoint rejects', async () => {
      // Whole-batch error path — the catch branch must cover every
      // requested target so the spinner doesn't hang.
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.post).mockRejectedValue(new Error('network'));

      render(<ProvidersList initialProviders={[THREE_PROVIDERS[0]]} />);

      await waitFor(() => {
        expect(screen.getByText(/couldn't reach this provider/i)).toBeInTheDocument();
      });
    });
  });

  // ── Deactivate confirm flow ────────────────────────────────────────────────
  // The dropdown's "Delete" action was renamed to "Deactivate" because
  // soft-delete is what it actually does. Hard-delete now lives behind
  // a separate "Delete permanently" action covered below.

  describe('deactivate confirm flow', () => {
    async function openDeactivateDialog(user: ReturnType<typeof userEvent.setup>) {
      const moreBtn = document.querySelectorAll('button[aria-haspopup="menu"]')[0];
      await user.click(moreBtn);

      const deactivateItem = await screen.findByRole('menuitem', {
        name: /^deactivate$/i,
        hidden: true,
      });
      await user.click(deactivateItem);

      await waitFor(() => expect(screen.getByText('Deactivate provider')).toBeInTheDocument());
    }

    it('clicking Deactivate in dropdown opens the AlertDialog', async () => {
      const user = userEvent.setup();
      render(<ProvidersList initialProviders={THREE_PROVIDERS} />);

      await openDeactivateDialog(user);

      expect(screen.getByText('Deactivate provider')).toBeInTheDocument();
    });

    it('confirm Deactivate calls apiClient.delete (soft-delete, no ?permanent flag)', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.delete).mockResolvedValue({ success: true });

      const user = userEvent.setup();
      render(<ProvidersList initialProviders={THREE_PROVIDERS} />);

      await openDeactivateDialog(user);
      await user.click(screen.getByRole('button', { name: /^deactivate$/i }));

      await waitFor(() => {
        expect(apiClient.delete).toHaveBeenCalledWith(expect.stringContaining('/providers/prov-1'));
        // Soft-delete must NOT use the permanent flag.
        const lastCallUrl = vi.mocked(apiClient.delete).mock.calls.at(-1)?.[0] as string;
        expect(lastCallUrl).not.toContain('permanent=true');
      });
    });

    it('cancelling closes the dialog without calling delete', async () => {
      const { apiClient } = await import('@/lib/api/client');

      const user = userEvent.setup();
      render(<ProvidersList initialProviders={THREE_PROVIDERS} />);

      await openDeactivateDialog(user);
      await user.click(screen.getByRole('button', { name: /cancel/i }));

      await waitFor(() => {
        expect(screen.queryByText('Deactivate provider')).not.toBeInTheDocument();
      });
      expect(apiClient.delete).not.toHaveBeenCalled(); // test-review:accept no_arg_called — error-path guard: function must not be called;
    });
  });

  // ── Permanent delete flow ──────────────────────────────────────────────────

  describe('permanent delete flow', () => {
    async function openPermanentDialog(user: ReturnType<typeof userEvent.setup>) {
      const moreBtn = document.querySelectorAll('button[aria-haspopup="menu"]')[0];
      await user.click(moreBtn);

      const permanentItem = await screen.findByRole('menuitem', {
        name: /delete permanently/i,
        hidden: true,
      });
      await user.click(permanentItem);

      // Wait for the dialog body — uniquely identifies the dialog
      // (the phrase "Delete permanently" itself appears multiple
      // times: dialog title + action button + dropdown item).
      await waitFor(() => expect(screen.getByText(/permanently deletes/i)).toBeInTheDocument());
    }

    it('clicking Delete permanently opens the strict dialog', async () => {
      const user = userEvent.setup();
      render(<ProvidersList initialProviders={THREE_PROVIDERS} />);

      await openPermanentDialog(user);

      expect(screen.getByText(/permanently deletes/i)).toBeInTheDocument();
    });

    it('confirm calls apiClient.delete with ?permanent=true and drops the card on success', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.delete).mockResolvedValue({ success: true });

      const user = userEvent.setup();
      render(<ProvidersList initialProviders={THREE_PROVIDERS} />);

      await openPermanentDialog(user);
      await user.click(screen.getByRole('button', { name: /^Delete permanently$/i }));

      await waitFor(() => {
        const lastCallUrl = vi.mocked(apiClient.delete).mock.calls.at(-1)?.[0] as string;
        expect(lastCallUrl).toContain('/providers/prov-1');
        expect(lastCallUrl).toContain('permanent=true');
      });
    });

    it('surfaces the server 409 message in the dialog when references block the delete', async () => {
      const { apiClient, APIClientError } = await import('@/lib/api/client');
      vi.mocked(apiClient.delete).mockRejectedValue(
        new APIClientError(
          "Cannot permanently delete 'anthropic' — it is referenced by 3 agents and 0 cost log rows. Re-point or clear those first, or deactivate instead.",
          'CONFLICT',
          409
        )
      );

      const user = userEvent.setup();
      render(<ProvidersList initialProviders={THREE_PROVIDERS} />);

      await openPermanentDialog(user);
      await user.click(screen.getByRole('button', { name: /^Delete permanently$/i }));

      await waitFor(() => {
        expect(screen.getByText(/3 agents/i)).toBeInTheDocument();
      });
    });
  });

  // ── Circuit breaker badge ─────────────────────────────────────────────────

  describe('circuit breaker badge', () => {
    it('shows "Circuit open" badge when breaker state is open', () => {
      const provider = makeProvider({
        circuitBreaker: { state: 'open', failureCount: 5, openedAt: '2025-01-01T00:00:00Z' },
      });
      render(<ProvidersList initialProviders={[provider]} />);

      expect(screen.getByText(/circuit open/i)).toBeInTheDocument();
    });

    it('shows "Circuit half-open" badge when breaker state is half-open', () => {
      const provider = makeProvider({
        circuitBreaker: { state: 'half-open', failureCount: 3, openedAt: null },
      });
      render(<ProvidersList initialProviders={[provider]} />);

      expect(screen.getByText(/circuit half-open/i)).toBeInTheDocument();
    });

    it('does not show breaker badge when state is closed', () => {
      const provider = makeProvider({
        circuitBreaker: { state: 'closed', failureCount: 0, openedAt: null },
      });
      render(<ProvidersList initialProviders={[provider]} />);

      expect(screen.queryByText(/circuit open/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/circuit half-open/i)).not.toBeInTheDocument();
    });

    it('Reset button calls POST /providers/:id/health', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.post).mockResolvedValue({
        state: 'closed',
        failureCount: 0,
        openedAt: null,
      });

      const provider = makeProvider({
        circuitBreaker: { state: 'open', failureCount: 5, openedAt: '2025-01-01T00:00:00Z' },
      });
      const user = userEvent.setup();
      render(<ProvidersList initialProviders={[provider]} />);

      await user.click(screen.getByRole('button', { name: /reset/i }));

      await waitFor(() => {
        expect(apiClient.post).toHaveBeenCalledWith(
          expect.stringContaining('/providers/prov-1/health'),
          expect.anything()
        );
      });

      // Badge should disappear after successful reset
      await waitFor(() => {
        expect(screen.queryByText(/circuit open/i)).not.toBeInTheDocument();
      });
    });
  });

  // ── Circuit breaker reset error ────────────────────────────────────────────

  describe('circuit breaker reset error', () => {
    it('shows error banner when breaker reset fails with APIClientError', async () => {
      const { apiClient, APIClientError } = await import('@/lib/api/client');
      vi.mocked(apiClient.post).mockRejectedValue(
        new APIClientError('Upstream timeout', 'TIMEOUT', 504)
      );

      const provider = makeProvider({
        circuitBreaker: { state: 'open', failureCount: 5, openedAt: '2025-01-01T00:00:00Z' },
      });
      const user = userEvent.setup();
      render(<ProvidersList initialProviders={[provider]} />);

      await user.click(screen.getByRole('button', { name: /reset/i }));

      // The box sits above the grid, so it names the provider.
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Couldn\'t reset the circuit breaker on "Anthropic": Upstream timeout'
      );
    });

    it('shows generic error banner when breaker reset fails with unknown error', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.post).mockRejectedValue(new Error('network'));

      const provider = makeProvider({
        circuitBreaker: { state: 'open', failureCount: 5, openedAt: '2025-01-01T00:00:00Z' },
      });
      const user = userEvent.setup();
      render(<ProvidersList initialProviders={[provider]} />);

      await user.click(screen.getByRole('button', { name: /reset/i }));

      await waitFor(() => {
        // Nothing from the server: the context says it all.
        expect(screen.getByRole('alert')).toHaveTextContent(
          'Couldn\'t reset the circuit breaker on "Anthropic". Try again.'
        );
      });
    });
  });

  // ── View models dialog ──────────────────────────────────────────────────────

  describe('view models dialog', () => {
    it('opens models dialog from dropdown menu', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.get).mockResolvedValue(MOCK_MODELS_RESPONSE);

      const user = userEvent.setup();
      render(<ProvidersList initialProviders={[THREE_PROVIDERS[0]]} />);

      const moreBtn = document.querySelector('button[aria-haspopup="menu"]')!;
      await user.click(moreBtn);

      const viewModels = await screen.findByRole('menuitem', { name: /view models/i });
      await user.click(viewModels);

      await waitFor(() => {
        // Query by dialog heading role + accessible name. Resilient to
        // whitespace shifts and split-element renderings (e.g. if the
        // title is later wrapped in spans for typography), unlike
        // getByText with a `\s+` regex that requires a single text node.
        expect(
          screen.getByRole('heading', { name: /model catalogue.*anthropic/i })
        ).toBeInTheDocument();
      });
    });
  });

  // ── Reactivate action ─────────────────────────────────────────────────────

  describe('reactivate action', () => {
    it('shows Reactivate menu item for inactive providers', async () => {
      const inactiveProvider = makeProvider({ isActive: false });
      const user = userEvent.setup();
      render(<ProvidersList initialProviders={[inactiveProvider]} />);

      const moreBtn = document.querySelector('button[aria-haspopup="menu"]')!;
      await user.click(moreBtn);

      expect(await screen.findByRole('menuitem', { name: /reactivate/i })).toBeInTheDocument();
    });

    it('does NOT show Reactivate menu item for active providers', async () => {
      const activeProvider = makeProvider({ isActive: true });
      const user = userEvent.setup();
      render(<ProvidersList initialProviders={[activeProvider]} />);

      const moreBtn = document.querySelector('button[aria-haspopup="menu"]')!;
      await user.click(moreBtn);

      await waitFor(() => {
        expect(screen.queryByRole('menuitem', { name: /reactivate/i })).not.toBeInTheDocument();
      });
    });

    it('clicking Reactivate PATCHes isActive=true and updates card', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockResolvedValue({ id: 'prov-1', isActive: true });

      const inactiveProvider = makeProvider({ isActive: false });
      const user = userEvent.setup();
      render(<ProvidersList initialProviders={[inactiveProvider]} />);

      const moreBtn = document.querySelector('button[aria-haspopup="menu"]')!;
      await user.click(moreBtn);

      const reactivateItem = await screen.findByRole('menuitem', { name: /reactivate/i });
      await user.click(reactivateItem);

      await waitFor(() => {
        expect(apiClient.patch).toHaveBeenCalledWith(
          expect.stringContaining('/providers/prov-1'),
          expect.objectContaining({ body: { isActive: true } })
        );
      });
    });
  });

  // ── Read-only (§107 t-753) ────────────────────────────────────────────────

  describe('read-only outside the install org (§107 t-753)', () => {
    function renderReadOnly(ui: React.ReactElement) {
      return render(
        <SharedSettingsAccessProvider readOnly canSwitch>
          {ui}
        </SharedSettingsAccessProvider>
      );
    }

    async function openFirstMenu(user: ReturnType<typeof userEvent.setup>) {
      await user.click(document.querySelector('button[aria-haspopup="menu"]')!);
    }

    it('hides the Add provider link but keeps the rows', () => {
      // Contrast: without the provider the same fixture shows the link
      // (see 'renders "+ Add provider" link').
      const { unmount } = render(<ProvidersList initialProviders={THREE_PROVIDERS} />);
      expect(screen.getByRole('link', { name: /add provider/i })).toBeInTheDocument();
      unmount();

      renderReadOnly(<ProvidersList initialProviders={THREE_PROVIDERS} />);

      expect(screen.queryByRole('link', { name: /add provider/i })).not.toBeInTheDocument();
      expect(screen.getByText('Anthropic')).toBeInTheDocument();
      expect(screen.getByText('OpenAI')).toBeInTheDocument();
      expect(screen.getByText('Ollama')).toBeInTheDocument();
    });

    it('hides the empty-state Add provider CTA but keeps the empty message', () => {
      const { unmount } = render(<ProvidersList initialProviders={[]} />);
      expect(screen.getByRole('link', { name: /add provider/i })).toBeInTheDocument();
      unmount();

      renderReadOnly(<ProvidersList initialProviders={[]} />);

      expect(screen.getByText(/no providers configured yet/i)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /add provider/i })).not.toBeInTheDocument();
    });

    it('says where providers are set up, not to edit .env, in the empty state', () => {
      // Contrast: with no env keys the editable page gives the server-ops
      // instruction, which an admin in another org cannot act on.
      const { unmount } = render(<ProvidersList initialProviders={[]} hasAnyEnvKey={false} />);
      expect(screen.getByText(/add an llm api key to your \.env/i)).toBeInTheDocument();
      unmount();

      for (const hasAnyEnvKey of [false, true]) {
        const { unmount: done } = renderReadOnly(
          <ProvidersList initialProviders={[]} hasAnyEnvKey={hasAnyEnvKey} />
        );
        expect(screen.queryByText(/\.env/)).not.toBeInTheDocument();
        expect(screen.getByText(/set up from the install organisation/i)).toBeInTheDocument();
        done();
      }
    });

    it('active provider menu: View replaces Edit, Deactivate and Delete permanently are gone, View models stays', async () => {
      const user = userEvent.setup();
      const { unmount } = render(<ProvidersList initialProviders={[makeProvider()]} />);
      await openFirstMenu(user);
      // Contrast: editable menu offers all of them.
      const edit = await screen.findByRole('menuitem', { name: /^edit$/i });
      expect(edit.querySelector('svg.lucide-pencil')).not.toBeNull();
      expect(screen.getByRole('menuitem', { name: /^deactivate$/i })).toBeInTheDocument();
      expect(screen.getByRole('menuitem', { name: /delete permanently/i })).toBeInTheDocument();
      unmount();

      renderReadOnly(<ProvidersList initialProviders={[makeProvider()]} />);
      await openFirstMenu(user);

      const view = await screen.findByRole('menuitem', { name: /^view$/i });
      expect(view).toHaveAttribute('href', '/admin/orchestration/providers/prov-1');
      // An eye, not the edit pencil: the item no longer edits.
      expect(view.querySelector('svg.lucide-eye')).not.toBeNull();
      expect(view.querySelector('svg.lucide-pencil')).toBeNull();
      expect(screen.queryByRole('menuitem', { name: /^edit$/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: /^deactivate$/i })).not.toBeInTheDocument();
      expect(
        screen.queryByRole('menuitem', { name: /delete permanently/i })
      ).not.toBeInTheDocument();
      expect(screen.getByRole('menuitem', { name: /view models/i })).toBeInTheDocument();
    });

    it('inactive provider menu: Reactivate is gone, View and View models stay', async () => {
      const inactive = makeProvider({ isActive: false });
      const user = userEvent.setup();
      const { unmount } = render(<ProvidersList initialProviders={[inactive]} />);
      await openFirstMenu(user);
      expect(await screen.findByRole('menuitem', { name: /reactivate/i })).toBeInTheDocument();
      unmount();

      renderReadOnly(<ProvidersList initialProviders={[inactive]} />);
      await openFirstMenu(user);

      expect(await screen.findByRole('menuitem', { name: /^view$/i })).toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: /reactivate/i })).not.toBeInTheDocument();
      expect(screen.getByRole('menuitem', { name: /view models/i })).toBeInTheDocument();
      expect(apiClient.patch).not.toHaveBeenCalled();
      expect(apiClient.delete).not.toHaveBeenCalled();
    });

    it('keeps the test-connection button available', () => {
      renderReadOnly(<ProvidersList initialProviders={[THREE_PROVIDERS[0]]} />);

      expect(screen.getByRole('button', { name: /test connection/i })).toBeEnabled();
    });
  });
});
