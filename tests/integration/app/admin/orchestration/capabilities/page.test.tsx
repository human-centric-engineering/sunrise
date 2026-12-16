// @vitest-environment happy-dom

/**
 * Integration Test: Admin Orchestration — Capabilities List Page
 *
 * Tests the server-component page at
 * `app/admin/orchestration/capabilities/page.tsx`.
 *
 * Test Coverage:
 * - Renders heading and description with valid serverFetch response
 * - Renders table rows from pre-fetched data
 * - "+ New Capability" link present
 * - Empty state when the API returns an empty list
 * - A failed load throws to the error boundary instead of rendering
 *   "No capabilities found" (#518)
 *
 * @see app/admin/orchestration/capabilities/page.tsx
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

import { apiFailure, apiSuccess } from '@/tests/helpers/api';

// ─── Mocks ────────────────────────────────────────────────────────────────────

// Only the network is faked: the real parseApiResponse and server-load run.
vi.mock('@/lib/api/server-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/server-fetch')>()),
  serverFetch: vi.fn(),
}));

vi.mock('@/lib/logging', () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    withContext: vi.fn(() => ({
      info: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
    })),
  },
}));

vi.mock('next/navigation', () => ({
  unstable_rethrow: vi.fn(),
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
    constructor(message: string) {
      super(message);
      this.name = 'APIClientError';
    }
  },
}));

// ─── Fixtures ─────────────────────────────────────────────────────────────────

function makeCapability(id: string, name: string, category = 'api') {
  return {
    id,
    name,
    slug: name.toLowerCase().replace(/\s+/g, '-'),
    description: 'A test capability',
    category,
    executionType: 'api',
    executionHandler: 'https://example.com/handler',
    executionConfig: null,
    functionDefinition: {},
    requiresApproval: false,
    rateLimit: null,
    isActive: true,
    createdBy: 'system',
    createdAt: new Date('2025-01-01').toISOString(),
    updatedAt: new Date('2025-01-01').toISOString(),
    deletedAt: null,
    metadata: {},
    _agents: [],
  };
}

const MOCK_CAPABILITIES = [
  makeCapability('cap-1', 'Search Knowledge', 'knowledge'),
  makeCapability('cap-2', 'Send Email', 'api'),
  makeCapability('cap-3', 'Notify Webhook', 'webhook'),
];

const MOCK_META = { page: 1, limit: 25, total: 3, totalPages: 1 };

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('CapabilitiesListPage (server component)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('draws no title of its own: the header strip names the page (#1444)', async () => {
    const { serverFetch } = await import('@/lib/api/server-fetch');
    vi.mocked(serverFetch).mockResolvedValue(apiSuccess(MOCK_CAPABILITIES, MOCK_META));

    const { default: CapabilitiesListPage } =
      await import('@/app/admin/orchestration/capabilities/page');

    render(await CapabilitiesListPage());

    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
  });

  it('renders capability names from pre-fetched data', async () => {
    const { serverFetch } = await import('@/lib/api/server-fetch');
    vi.mocked(serverFetch).mockResolvedValue(apiSuccess(MOCK_CAPABILITIES, MOCK_META));

    const { default: CapabilitiesListPage } =
      await import('@/app/admin/orchestration/capabilities/page');

    render(await CapabilitiesListPage());

    await waitFor(() => {
      expect(screen.getByText('Search Knowledge')).toBeInTheDocument();
      expect(screen.getByText('Send Email')).toBeInTheDocument();
      expect(screen.getByText('Notify Webhook')).toBeInTheDocument();
    });
  });

  it('renders "+ New Capability" link', async () => {
    const { serverFetch } = await import('@/lib/api/server-fetch');
    vi.mocked(serverFetch).mockResolvedValue(apiSuccess(MOCK_CAPABILITIES, MOCK_META));

    const { default: CapabilitiesListPage } =
      await import('@/app/admin/orchestration/capabilities/page');

    render(await CapabilitiesListPage());

    await waitFor(() => {
      expect(screen.getByRole('link', { name: /new capability/i })).toBeInTheDocument();
    });
  });

  it('renders the empty state when there are no capabilities', async () => {
    const { serverFetch } = await import('@/lib/api/server-fetch');
    vi.mocked(serverFetch).mockResolvedValue(apiSuccess([]));

    const { default: CapabilitiesListPage } =
      await import('@/app/admin/orchestration/capabilities/page');

    render(await CapabilitiesListPage());

    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    expect(screen.getByText(/no capabilities found/i)).toBeInTheDocument();
  });

  it('throws to the error boundary when the capabilities API answers 500', async () => {
    const { serverFetch } = await import('@/lib/api/server-fetch');
    const { ServerLoadError } = await import('@/lib/api/server-load');
    vi.mocked(serverFetch).mockResolvedValue(apiFailure(500));

    const { default: CapabilitiesListPage } =
      await import('@/app/admin/orchestration/capabilities/page');

    await expect(CapabilitiesListPage()).rejects.toBeInstanceOf(ServerLoadError);
  });

  it('throws to the error boundary when serverFetch rejects', async () => {
    const { serverFetch } = await import('@/lib/api/server-fetch');
    const { ServerLoadError } = await import('@/lib/api/server-load');
    vi.mocked(serverFetch).mockRejectedValue(new Error('Network error'));

    const { default: CapabilitiesListPage } =
      await import('@/app/admin/orchestration/capabilities/page');

    await expect(CapabilitiesListPage()).rejects.toBeInstanceOf(ServerLoadError);
  });
});
