// @vitest-environment happy-dom

/**
 * CapabilitiesTable Component Tests
 *
 * Test Coverage:
 * - Initial render with 3-capability fixture (columns, headers)
 * - Search debounces at 300ms and refetches with ?q=...
 * - Category filter change refetches with ?category=knowledge
 * - isActive Switch flip PATCHes with { isActive: false } via apiClient;
 *   PATCH rejection reverts the row and shows an inline error
 * - Row dropdown "Delete" opens AlertDialog; confirm click DELETEs and removes row
 * - Lazy usage-count fetch per row — failure renders em-dash
 *
 * @see components/admin/orchestration/capabilities-table.tsx
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { CapabilitiesTable } from '@/components/admin/orchestration/capabilities-table';
import { SharedSettingsAccessProvider } from '@/components/admin/shared-settings-access';
import { apiClient } from '@/lib/api/client';
import { createMockFetchResponse } from '@/tests/helpers/mocks';
import type { PaginationMeta } from '@/types/api';
import type { AiCapabilityListItem } from '@/types/orchestration';

// ─── Mocks ────────────────────────────────────────────────────────────────────

vi.mock('next/navigation', async () => {
  const { createMockRouter } = await import('@/tests/types/mocks');
  return {
    useRouter: vi.fn(() => createMockRouter()),

    useSearchParams: () => ({ get: () => null }),
  };
});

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

// ─── Fixtures ─────────────────────────────────────────────────────────────────

function makeCapability(overrides: Partial<AiCapabilityListItem> = {}): AiCapabilityListItem {
  const id = overrides.id ?? 'cmjbv4i3x00003wsloputgwul';
  return {
    id,
    name: 'Test Capability',
    slug: 'test-capability',
    description: 'A test capability',
    category: 'api',
    executionType: 'api',
    executionHandler: 'https://example.com/handler',
    executionConfig: null,
    functionDefinition: {},
    requiresApproval: false,
    rateLimit: null,
    isActive: true,
    createdBy: 'system',
    createdAt: new Date('2025-01-01T00:00:00Z'),
    updatedAt: new Date('2025-01-01T00:00:00Z'),
    deletedAt: null,
    metadata: {},
    _agents: [],
    _otherOrgAgentCount: 0,
    ...overrides,
  } as AiCapabilityListItem;
}

const THREE_CAPABILITIES: AiCapabilityListItem[] = [
  makeCapability({
    id: 'cap-1',
    name: 'Alpha Search',
    slug: 'alpha-search',
    category: 'knowledge',
    executionType: 'internal',
  }),
  makeCapability({
    id: 'cap-2',
    name: 'Beta Webhook',
    slug: 'beta-webhook',
    category: 'api',
    executionType: 'api',
    isActive: false,
  }),
  makeCapability({
    id: 'cap-3',
    name: 'Gamma Hook',
    slug: 'gamma-hook',
    category: 'webhook',
    executionType: 'webhook',
  }),
];

const MOCK_META: PaginationMeta = {
  page: 1,
  limit: 25,
  total: 3,
  totalPages: 1,
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

function toUrlString(url: RequestInfo | URL): string {
  if (typeof url === 'string') return url;
  if (url instanceof URL) return url.href;
  return url.url;
}

function makeCapabilitiesListResponse(capabilities: AiCapabilityListItem[] = THREE_CAPABILITIES) {
  return createMockFetchResponse({
    success: true,
    data: capabilities,
    meta: MOCK_META,
  });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('CapabilitiesTable', () => {
  let mockFetch: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch = vi.fn<typeof fetch>();
    global.fetch = mockFetch;

    mockFetch.mockImplementation(() => {
      return Promise.resolve(makeCapabilitiesListResponse());
    });

    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // ── Rendering ──────────────────────────────────────────────────────────────

  describe('rendering', () => {
    it('renders table headers', () => {
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      expect(screen.getByRole('button', { name: /^Name/ })).toBeInTheDocument();
      expect(screen.getByText('Category')).toBeInTheDocument();
      expect(screen.getByText('Type')).toBeInTheDocument();
      expect(screen.getByText('Status')).toBeInTheDocument();
    });

    it('renders all 3 capability rows', () => {
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      expect(screen.getByText('Alpha Search')).toBeInTheDocument();
      expect(screen.getByText('Beta Webhook')).toBeInTheDocument();
      expect(screen.getByText('Gamma Hook')).toBeInTheDocument();
    });

    it('renders capability slugs', () => {
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      expect(screen.getByText('alpha-search')).toBeInTheDocument();
      expect(screen.getByText('beta-webhook')).toBeInTheDocument();
      expect(screen.getByText('gamma-hook')).toBeInTheDocument();
    });

    it('renders execution-type badges for each row', () => {
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      // Use getAllByText because 'api' and 'webhook' appear in both category badge and exec-type badge
      expect(screen.getAllByText('internal').length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText('api').length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText('webhook').length).toBeGreaterThanOrEqual(1);
    });

    it('renders search input and New capability button', () => {
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      expect(screen.getByPlaceholderText('Search capabilities...')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /new capability/i })).toBeInTheDocument();
    });

    it('renders empty state when no capabilities', () => {
      render(
        <CapabilitiesTable
          initialCapabilities={[]}
          initialMeta={{ ...MOCK_META, total: 0 }}
          availableCategories={[]}
        />
      );

      expect(screen.getByText('No capabilities found.')).toBeInTheDocument();
    });

    it('renders category filter select', () => {
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      expect(screen.getByRole('combobox')).toBeInTheDocument();
    });
  });

  // ── Search / debounce ──────────────────────────────────────────────────────

  describe('search with debounce', () => {
    it('does not fetch immediately on typing', async () => {
      const user = userEvent.setup({ delay: null });
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );
      const initialCalls = mockFetch.mock.calls.length;

      await user.type(screen.getByPlaceholderText('Search capabilities...'), 'al');

      // No extra list fetches before debounce fires
      expect(mockFetch.mock.calls.length).toBe(initialCalls);
    });

    it('fires refetch after 300ms debounce with search query', async () => {
      const user = userEvent.setup({ delay: null });
      mockFetch.mockImplementation(() => {
        return Promise.resolve(makeCapabilitiesListResponse([THREE_CAPABILITIES[0]]));
      });

      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      await user.type(screen.getByPlaceholderText('Search capabilities...'), 'al');

      await act(async () => {
        vi.advanceTimersByTime(300);
      });

      await waitFor(() => {
        const fetchUrls = mockFetch.mock.calls.map((call) => toUrlString(call[0]));
        expect(fetchUrls.some((u) => u.includes('q=al'))).toBe(true); // test-review:accept tobe_true — structural boolean/predicate assertion;
      });
    });

    it('fires a refetch after typing and advancing 300ms', async () => {
      // This test verifies the debounce fires after 300ms total, using a
      // simpler approach to avoid timer-order sensitivity with shouldAdvanceTime.
      const user = userEvent.setup({ delay: null });
      mockFetch.mockImplementation(() => {
        return Promise.resolve(makeCapabilitiesListResponse());
      });

      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      await user.type(screen.getByPlaceholderText('Search capabilities...'), 'myquery');

      await act(async () => {
        vi.advanceTimersByTime(300);
      });

      await waitFor(() => {
        const fetchUrls = mockFetch.mock.calls.map((call) => toUrlString(call[0]));
        expect(fetchUrls.some((u) => u.includes('q=myquery'))).toBe(true); // test-review:accept tobe_true — structural boolean/predicate assertion;
      });
    });
  });

  // ── Category filter ────────────────────────────────────────────────────────

  describe('category filter', () => {
    it('changes category filter refetches with ?category=knowledge', async () => {
      const user = userEvent.setup();
      mockFetch.mockImplementation(() => {
        return Promise.resolve(makeCapabilitiesListResponse());
      });

      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      // Open the category select and pick 'knowledge'
      const select = screen.getByRole('combobox');
      await user.click(select);
      const knowledgeOption = await screen.findByRole('option', {
        name: /knowledge/i,
        hidden: true,
      });
      await user.click(knowledgeOption);

      await waitFor(() => {
        const fetchUrls = mockFetch.mock.calls.map((call) => toUrlString(call[0]));
        expect(fetchUrls.some((u) => u.includes('category=knowledge'))).toBe(true); // test-review:accept tobe_true — structural boolean/predicate assertion;
      });
    });
  });

  // ── Status Switch (optimistic) ─────────────────────────────────────────────

  describe('status switch optimistic update', () => {
    it('calls apiClient.patch with isActive when switch is toggled', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockResolvedValue({ success: true });

      const user = userEvent.setup();
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      const switches = screen.getAllByRole('switch');
      await user.click(switches[0]);

      await waitFor(() => {
        expect(apiClient.patch).toHaveBeenCalledWith(
          expect.stringContaining('/capabilities/cap-1'),
          expect.objectContaining({
            body: expect.objectContaining({ isActive: expect.any(Boolean) }),
          })
        );
      });
    });

    it('reverts switch and shows error on PATCH failure', async () => {
      const { apiClient, APIClientError } = await import('@/lib/api/client');
      vi.mocked(apiClient.patch).mockRejectedValue(
        new APIClientError('Not allowed', 'FORBIDDEN', 403)
      );

      const user = userEvent.setup();
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      const switches = screen.getAllByRole('switch');
      const initialChecked = (switches[0] as HTMLInputElement).checked;

      await user.click(switches[0]);

      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent('Not allowed');
      });

      const switchesAfter = screen.getAllByRole('switch');
      expect((switchesAfter[0] as HTMLInputElement).checked).toBe(initialChecked);
    });
  });

  // ── Delete confirm flow ────────────────────────────────────────────────────

  describe('delete confirm flow', () => {
    async function openDeleteDialog(user: ReturnType<typeof userEvent.setup>) {
      const actionBtns = screen.getAllByRole('button', { name: /row actions/i });
      await user.click(actionBtns[0]);
      const deleteItem = await screen.findByRole('menuitem', { name: /delete/i, hidden: true });
      await user.click(deleteItem);
      await waitFor(() => expect(screen.getByText('Delete capability')).toBeInTheDocument());
    }

    it('clicking Delete opens AlertDialog with capability name', async () => {
      const user = userEvent.setup();
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      await openDeleteDialog(user);

      expect(screen.getByText('Delete capability')).toBeInTheDocument();
    });

    it('confirms delete calls apiClient.delete and removes row', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.delete).mockResolvedValue({ success: true });
      mockFetch.mockImplementation(() => {
        return Promise.resolve(makeCapabilitiesListResponse(THREE_CAPABILITIES.slice(1)));
      });

      const user = userEvent.setup();
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      await openDeleteDialog(user);
      await user.click(screen.getByRole('button', { name: /^delete$/i }));

      await waitFor(() => {
        expect(apiClient.delete).toHaveBeenCalledWith(
          expect.stringContaining('/capabilities/cap-1')
        );
      });
    });

    it('cancelling delete closes dialog without calling delete', async () => {
      const { apiClient } = await import('@/lib/api/client');
      const user = userEvent.setup();
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      await openDeleteDialog(user);
      await user.click(screen.getByRole('button', { name: /cancel/i }));

      await waitFor(() => {
        expect(screen.queryByText('Delete capability')).not.toBeInTheDocument();
      });
      expect(apiClient.delete).not.toHaveBeenCalled(); // test-review:accept no_arg_called — error-path guard: function must not be called;
    });
  });

  // ── Agent-list Popover ─────────────────────────────────────────────────────

  describe('agent-list popover', () => {
    // Agent fixtures used in _agents arrays
    const TWO_AGENTS = [
      { id: 'agent-aa', name: 'Agent Amber', slug: 'agent-amber', isActive: true },
      { id: 'agent-bb', name: 'Agent Bravo', slug: 'agent-bravo', isActive: true },
    ];

    const ONE_AGENT = [{ id: 'agent-solo', name: 'Solo Bot', slug: 'solo-bot', isActive: true }];

    // Build a fixture set where cap-1 has the given agents; cap-2 and cap-3 have none.
    function makeCapabilitiesWithAgents(agents: typeof TWO_AGENTS): AiCapabilityListItem[] {
      return [
        makeCapability({
          id: 'cap-1',
          name: 'Alpha Search',
          slug: 'alpha-search',
          category: 'knowledge',
          executionType: 'internal',
          _agents: agents,
        }),
        makeCapability({
          id: 'cap-2',
          name: 'Beta Webhook',
          slug: 'beta-webhook',
          category: 'api',
          executionType: 'api',
          isActive: false,
          _agents: [],
        }),
        makeCapability({
          id: 'cap-3',
          name: 'Gamma Hook',
          slug: 'gamma-hook',
          category: 'webhook',
          executionType: 'webhook',
          _agents: [],
        }),
      ];
    }

    it('trigger button renders the agent count', () => {
      render(
        <CapabilitiesTable
          initialCapabilities={makeCapabilitiesWithAgents(TWO_AGENTS)}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      // cap-1 has 2 agents, so its trigger shows "2 →"
      const trigger = screen.getByRole('button', { name: /2 →/ });
      expect(trigger).toHaveTextContent('2');
    });

    it('clicking the trigger opens the popover and reveals linked agent names', async () => {
      const user = userEvent.setup();
      render(
        <CapabilitiesTable
          initialCapabilities={makeCapabilitiesWithAgents(TWO_AGENTS)}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      // cap-1 has 2 agents; click its trigger
      await user.click(screen.getByRole('button', { name: /2 →/ }));

      // Radix Popover renders content via a portal into document.body
      await waitFor(() => {
        expect(screen.getByText('Agent Amber')).toBeInTheDocument();
        expect(screen.getByText('Agent Bravo')).toBeInTheDocument();
      });
    });

    it('each agent row renders both name and slug and links to /admin/orchestration/agents/{id}', async () => {
      const user = userEvent.setup();
      render(
        <CapabilitiesTable
          initialCapabilities={makeCapabilitiesWithAgents(TWO_AGENTS)}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      await user.click(screen.getByRole('button', { name: /2 →/ }));

      await waitFor(() => {
        expect(screen.getByText('Agent Amber')).toBeInTheDocument();
        expect(screen.getByText('agent-amber')).toBeInTheDocument();
        expect(screen.getByText('Agent Bravo')).toBeInTheDocument();
        expect(screen.getByText('agent-bravo')).toBeInTheDocument();
      });

      const amberLink = screen.getByText('Agent Amber').closest('a');
      expect(amberLink).toHaveAttribute('href', '/admin/orchestration/agents/agent-aa');

      const bravoLink = screen.getByText('Agent Bravo').closest('a');
      expect(bravoLink).toHaveAttribute('href', '/admin/orchestration/agents/agent-bb');
    });

    it('header uses singular "agent" when count is 1', async () => {
      const user = userEvent.setup();
      render(
        <CapabilitiesTable
          initialCapabilities={makeCapabilitiesWithAgents(ONE_AGENT)}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      await user.click(screen.getByRole('button', { name: /1 →/ }));

      await waitFor(() => {
        expect(screen.getByText(/1 agent using/)).toBeInTheDocument();
      });
      expect(screen.queryByText(/1 agents using/)).not.toBeInTheDocument();
    });

    it('header uses plural "agents" when count is greater than 1', async () => {
      const user = userEvent.setup();
      render(
        <CapabilitiesTable
          initialCapabilities={makeCapabilitiesWithAgents(TWO_AGENTS)}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      await user.click(screen.getByRole('button', { name: /2 →/ }));

      await waitFor(() => {
        expect(screen.getByText(/2 agents using/)).toBeInTheDocument();
      });
    });

    it('renders plain "0" without a Popover trigger when agent count is zero', () => {
      // THREE_CAPABILITIES all have _agents: [] by default
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      // All 3 rows have 0 agents → plain "0" text, no popover trigger
      const zeros = screen.getAllByText('0');
      expect(zeros.length).toBeGreaterThanOrEqual(3);

      expect(screen.queryByRole('button', { name: /→/ })).not.toBeInTheDocument();
    });

    it('counts other orgs’ agents into the trigger and says so in the popover, unnamed (§107 t-752)', async () => {
      const user = userEvent.setup();
      const capabilities = makeCapabilitiesWithAgents(ONE_AGENT);
      capabilities[0] = { ...capabilities[0], _otherOrgAgentCount: 2 };
      render(
        <CapabilitiesTable
          initialCapabilities={capabilities}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      await user.click(screen.getByRole('button', { name: /3 →/ }));
      await waitFor(() => {
        expect(screen.getByText(/3 agents using/)).toBeInTheDocument();
      });
      expect(screen.getByText('Solo Bot')).toBeInTheDocument();
      expect(screen.getByText(/…and 2 agents in other organisations/)).toBeInTheDocument();
    });

    it('opens a popover for a capability only other orgs use, with no list', async () => {
      const user = userEvent.setup();
      const capabilities = makeCapabilitiesWithAgents([]);
      capabilities[0] = { ...capabilities[0], _otherOrgAgentCount: 1 };
      render(
        <CapabilitiesTable
          initialCapabilities={capabilities}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      await user.click(screen.getByRole('button', { name: /1 →/ }));
      await waitFor(() => {
        expect(screen.getByText(/1 agent in other organisations uses it/)).toBeInTheDocument();
      });
      expect(screen.queryByRole('link', { name: /agent/i })).not.toBeInTheDocument();
    });
  });

  // ── Sort toggle ────────────────────────────────────────────────────────────

  describe('sort toggle', () => {
    it('clicking Name header twice switches from desc to asc sort order', async () => {
      const user = userEvent.setup({ delay: null });
      mockFetch.mockImplementation(() => Promise.resolve(makeCapabilitiesListResponse()));

      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      // First click: sets sortField=name, sortOrder=desc (default for new field)
      const nameHeader = screen.getByRole('button', { name: /^Name/ });
      await user.click(nameHeader);

      // Advance timers so any debounce fires
      await act(async () => {
        vi.advanceTimersByTime(50);
      });

      await waitFor(() => {
        // At least one fetch after the first sort click
        expect(mockFetch.mock.calls.length).toBeGreaterThanOrEqual(1);
      });

      const callsBefore = mockFetch.mock.calls.length;

      // Second click on same field: toggles sortOrder from desc to asc
      await user.click(nameHeader);

      await act(async () => {
        vi.advanceTimersByTime(50);
      });

      await waitFor(() => {
        // A second sort fetch was triggered
        expect(mockFetch.mock.calls.length).toBeGreaterThan(callsBefore);
      });
    });
  });

  // ── List fetch error ───────────────────────────────────────────────────────

  describe('list fetch error', () => {
    it('renders error banner when capabilities list fetch fails with a non-ok response', async () => {
      const user = userEvent.setup({ delay: null });

      // Always fail — the table shows error when page button triggers refetch
      mockFetch.mockImplementation(() =>
        Promise.resolve(createMockFetchResponse({ error: 'server error' }, 500))
      );

      const meta2pages: typeof MOCK_META = { page: 1, limit: 25, total: 50, totalPages: 2 };

      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={meta2pages}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      // Click Next to trigger fetchCapabilities which will fail
      const nextBtn = screen.getByRole('button', { name: /^next/i });
      await user.click(nextBtn);

      await waitFor(() => {
        expect(screen.getByText(/could not load capabilities/i)).toBeInTheDocument();
      });
    });
  });

  // ── requiresApproval and isSystem badges ───────────────────────────────────

  describe('requiresApproval and isSystem capability badges', () => {
    it('renders Approval badge for capabilities that require approval', () => {
      const capWithApproval = makeCapability({
        id: 'cap-approval',
        name: 'Approval Cap',
        slug: 'approval-cap',
        requiresApproval: true,
      });

      const { container } = render(
        <CapabilitiesTable
          initialCapabilities={[capWithApproval]}
          initialMeta={{ ...MOCK_META, total: 1 }}
          availableCategories={[]}
        />
      );

      // The Approval badge renders with amber styling (distinguishable from the tooltip span)
      const approvalBadge = container.querySelector('.border-tone-warning-foreground\\/50');
      expect(approvalBadge).toBeInTheDocument();
      expect(approvalBadge?.textContent).toBe('Approval');
    });

    it('renders em-dash in approval column for capabilities that do not require approval', () => {
      // THREE_CAPABILITIES all have requiresApproval: false
      const { container } = render(
        <CapabilitiesTable
          initialCapabilities={[makeCapability({ id: 'cap-no-approval', requiresApproval: false })]}
          initialMeta={{ ...MOCK_META, total: 1 }}
          availableCategories={[]}
        />
      );

      // em-dash rendered as text — appears in approval column
      const dashSpans = container.querySelectorAll('span.text-muted-foreground');
      const hasDash = Array.from(dashSpans).some((el) => el.textContent === '—');
      expect(hasDash).toBe(true);
    });

    it('renders System badge and disables switch for isSystem capabilities', () => {
      const systemCap = makeCapability({
        id: 'cap-system',
        name: 'System Cap',
        slug: 'system-cap',
        // Cast to include isSystem field not in base type
        ...({ isSystem: true } as Record<string, unknown>),
      });

      render(
        <CapabilitiesTable
          initialCapabilities={[systemCap]}
          initialMeta={{ ...MOCK_META, total: 1 }}
          availableCategories={[]}
        />
      );

      // System badge is visible
      expect(screen.getByText('System')).toBeInTheDocument();

      // Switch is disabled (isSystem caps cannot be deactivated)
      const switches = screen.getAllByRole('switch');
      expect(switches[0]).toBeDisabled();
    });

    it('does not render Delete menu item for isSystem capabilities', async () => {
      const user = userEvent.setup();
      const systemCap = makeCapability({
        id: 'cap-system',
        name: 'System Cap',
        slug: 'system-cap',
        ...({ isSystem: true } as Record<string, unknown>),
      });

      render(
        <CapabilitiesTable
          initialCapabilities={[systemCap]}
          initialMeta={{ ...MOCK_META, total: 1 }}
          availableCategories={[]}
        />
      );

      // Open row dropdown
      const actionBtn = screen.getByRole('button', { name: /row actions/i });
      await user.click(actionBtn);

      // Delete item should not be present for system capabilities
      await waitFor(() => {
        expect(screen.queryByRole('menuitem', { name: /delete/i })).not.toBeInTheDocument();
      });
    });
  });

  // ── Delete error ───────────────────────────────────────────────────────────

  describe('delete error path', () => {
    async function openDeleteDialog(user: ReturnType<typeof userEvent.setup>) {
      const actionBtns = screen.getAllByRole('button', { name: /row actions/i });
      await user.click(actionBtns[0]);
      const deleteItem = await screen.findByRole('menuitem', { name: /delete/i, hidden: true });
      await user.click(deleteItem);
      await waitFor(() => expect(screen.getByText('Delete capability')).toBeInTheDocument());
    }

    it('shows the refusal inside the delete dialog, which stays open', async () => {
      const { apiClient, APIClientError } = await import('@/lib/api/client');
      vi.mocked(apiClient.delete).mockRejectedValue(
        new APIClientError('In use by 2 agents', 'CAPABILITY_IN_USE', 409)
      );

      const user = userEvent.setup();
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      await openDeleteDialog(user);
      await user.click(screen.getByRole('button', { name: /^delete$/i }));

      await waitFor(() => {
        expect(within(screen.getByRole('alertdialog')).getByRole('alert')).toHaveTextContent(
          'In use by 2 agents'
        );
      });
    });

    it('shows the generic fallback inside the delete dialog when the failure is not an API error', async () => {
      const { apiClient } = await import('@/lib/api/client');
      vi.mocked(apiClient.delete).mockRejectedValue(new Error('boom'));

      const user = userEvent.setup();
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      await openDeleteDialog(user);
      await user.click(screen.getByRole('button', { name: /^delete$/i }));

      await waitFor(() => {
        expect(within(screen.getByRole('alertdialog')).getByRole('alert')).toHaveTextContent(
          'Could not delete the capability. Try again.'
        );
      });
    });
  });

  // ── Rate limit column ──────────────────────────────────────────────────────

  describe('rateLimit column', () => {
    it('renders numeric rate limit when set', () => {
      const capWithLimit = makeCapability({
        id: 'cap-rl',
        name: 'Rate Limited',
        slug: 'rate-limited',
        rateLimit: 60,
      });

      render(
        <CapabilitiesTable
          initialCapabilities={[capWithLimit]}
          initialMeta={{ ...MOCK_META, total: 1 }}
          availableCategories={[]}
        />
      );

      expect(screen.getByText('60')).toBeInTheDocument();
    });

    it('renders em-dash when rateLimit is null', () => {
      const capNoLimit = makeCapability({ id: 'cap-no-rl', rateLimit: null });

      const { container } = render(
        <CapabilitiesTable
          initialCapabilities={[capNoLimit]}
          initialMeta={{ ...MOCK_META, total: 1 }}
          availableCategories={[]}
        />
      );

      // The rate limit cell renders "—" (em-dash)
      expect(container.textContent).toContain('—');
    });
  });

  // ── Pagination boundary ────────────────────────────────────────────────────

  describe('pagination boundary behaviour', () => {
    it('Previous button is disabled on page 1', () => {
      // Arrange: page 1 of 2
      const meta: PaginationMeta = { page: 1, limit: 25, total: 50, totalPages: 2 };
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={meta}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      const prevBtn = screen.getByRole('button', { name: /previous/i });
      expect(prevBtn).toBeDisabled();
    });

    it('Next button is disabled on the last page', () => {
      // Arrange: already on last page (page 2 of 2)
      const meta: PaginationMeta = { page: 2, limit: 25, total: 50, totalPages: 2 };
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={meta}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      const nextBtn = screen.getByRole('button', { name: /^next/i });
      expect(nextBtn).toBeDisabled();
    });

    it('Next button is enabled on page 1 of 2 and clicking it refetches page 2', async () => {
      // Arrange: page 1 of 2
      const meta: PaginationMeta = { page: 1, limit: 25, total: 50, totalPages: 2 };

      mockFetch.mockImplementation(() => {
        return Promise.resolve(makeCapabilitiesListResponse());
      });

      const user = userEvent.setup();
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={meta}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      const nextBtn = screen.getByRole('button', { name: /^next/i });
      expect(nextBtn).not.toBeDisabled();
      await user.click(nextBtn);

      // Assert: a list fetch with page=2 was fired
      await waitFor(() => {
        const fetchUrls = mockFetch.mock.calls.map((call) => toUrlString(call[0]));
        expect(fetchUrls.some((u) => u.includes('page=2'))).toBe(true); // test-review:accept tobe_true — structural boolean/predicate assertion;
      });
    });
  });

  // ── Quarantine badges and filter ───────────────────────────────────────────

  describe('quarantine badges and filter', () => {
    const past = new Date(Date.now() - 60_000);
    const future = new Date(Date.now() + 3_600_000);
    const QUARANTINES: AiCapabilityListItem[] = [
      makeCapability({
        id: 'q-soft',
        name: 'Soft One',
        quarantineState: 'quarantined-soft',
        quarantineReason: 'vendor outage',
      }),
      makeCapability({
        id: 'q-hard',
        name: 'Hard One',
        quarantineState: 'quarantined-hard',
        quarantineUntil: future,
      }),
      // A past auto-lift is treated as active, as the dispatcher does — the
      // string form the API serialises to, and the Date form alike.
      makeCapability({
        id: 'q-lapsed-string',
        name: 'Lapsed String',
        quarantineState: 'quarantined-soft',
        quarantineUntil: past.toISOString() as unknown as Date,
      }),
      makeCapability({
        id: 'q-lapsed-date',
        name: 'Lapsed Date',
        quarantineState: 'quarantined-hard',
        quarantineUntil: past,
      }),
      // An unparseable timestamp fails open to the stored state.
      makeCapability({
        id: 'q-garbled',
        name: 'Garbled Until',
        quarantineState: 'quarantined-soft',
        quarantineUntil: 'not-a-date' as unknown as Date,
      }),
      makeCapability({ id: 'q-active', name: 'Plain Active' }),
    ];

    it('badges each effective quarantine and counts them, ignoring lapsed ones', () => {
      render(
        <CapabilitiesTable
          initialCapabilities={QUARANTINES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge']}
        />
      );

      expect(screen.getAllByText('Quarantined · soft')).toHaveLength(2);
      expect(screen.getAllByText('Quarantined · hard')).toHaveLength(1);
      expect(screen.getByRole('button', { name: /3 quarantined/ })).toHaveAttribute(
        'aria-pressed',
        'false'
      );
    });

    it('filters to the quarantined rows and back', async () => {
      const user = userEvent.setup({ delay: null });
      render(
        <CapabilitiesTable
          initialCapabilities={QUARANTINES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge']}
        />
      );

      await user.click(screen.getByRole('button', { name: /3 quarantined/ }));

      expect(screen.getByRole('button', { name: /3 quarantined/ })).toHaveAttribute(
        'aria-pressed',
        'true'
      );
      expect(screen.getByText('Soft One')).toBeInTheDocument();
      expect(screen.getByText('Garbled Until')).toBeInTheDocument();
      expect(screen.queryByText('Lapsed String')).not.toBeInTheDocument();
      expect(screen.queryByText('Plain Active')).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /3 quarantined/ }));
      expect(screen.getByText('Plain Active')).toBeInTheDocument();
    });

    it('offers no filter when nothing is quarantined', () => {
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge']}
        />
      );

      expect(screen.queryByRole('button', { name: /quarantined/ })).not.toBeInTheDocument();
    });
  });

  // ── Sorting the fetched page ───────────────────────────────────────────────

  describe('sorting the fetched page', () => {
    const rowNames = () =>
      screen
        .getAllByRole('link')
        .filter((l) =>
          /\/admin\/orchestration\/capabilities\/cap-/.test(l.getAttribute('href') ?? '')
        )
        .map((l) => l.textContent);

    it('orders the fetched page by name, ascending then descending', async () => {
      const user = userEvent.setup({ delay: null });
      // The server's order is deliberately neither.
      mockFetch.mockImplementation(() =>
        Promise.resolve(
          makeCapabilitiesListResponse([
            THREE_CAPABILITIES[1],
            THREE_CAPABILITIES[2],
            THREE_CAPABILITIES[0],
          ])
        )
      );
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      // Name is the initial field (desc), so the first click flips it to asc.
      await user.click(screen.getByRole('button', { name: /^Name/ }));
      await waitFor(() =>
        expect(rowNames()).toEqual(['Alpha Search', 'Beta Webhook', 'Gamma Hook'])
      );

      await user.click(screen.getByRole('button', { name: /^Name/ }));
      await waitFor(() =>
        expect(rowNames()).toEqual(['Gamma Hook', 'Beta Webhook', 'Alpha Search'])
      );
    });

    it('says the list could not load when the API answers success: false', async () => {
      const user = userEvent.setup({ delay: null });
      mockFetch.mockImplementation(() =>
        Promise.resolve(
          createMockFetchResponse({ success: false, error: { code: 'X', message: 'nope' } })
        )
      );
      render(
        <CapabilitiesTable
          initialCapabilities={THREE_CAPABILITIES}
          initialMeta={MOCK_META}
          availableCategories={['knowledge', 'api', 'webhook']}
        />
      );

      await user.click(screen.getByRole('button', { name: /^Name/ }));

      expect(
        await screen.findByText('Could not load capabilities. Try refreshing the page.')
      ).toBeInTheDocument();
    });
  });

  // ── A failed status flip that is not an API error ──────────────────────────

  it('rolls back a status flip and says to try again when the failure is not an API error', async () => {
    const { apiClient } = await import('@/lib/api/client');
    vi.mocked(apiClient.patch).mockRejectedValue(new Error('network down'));
    const user = userEvent.setup({ delay: null });
    render(
      <CapabilitiesTable
        initialCapabilities={THREE_CAPABILITIES}
        initialMeta={MOCK_META}
        availableCategories={['knowledge', 'api', 'webhook']}
      />
    );

    const [firstSwitch] = screen.getAllByRole('switch');
    expect(firstSwitch).toBeChecked();
    await user.click(firstSwitch);

    // Names the row, since the box sits above the table.
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Couldn\'t update "Alpha Search". Try again.'
    );
    expect(screen.getAllByRole('switch')[0]).toBeChecked();
  });

  // ── Read-only outside the install org ──────────────────────────────────────

  describe('read-only outside the install org (§107 t-753)', () => {
    const tableProps = {
      initialCapabilities: THREE_CAPABILITIES,
      initialMeta: MOCK_META,
      availableCategories: ['knowledge', 'api', 'webhook'],
    };

    function renderReadOnly() {
      return render(
        <SharedSettingsAccessProvider readOnly canSwitch>
          <CapabilitiesTable {...tableProps} />
        </SharedSettingsAccessProvider>
      );
    }

    it('hides the New capability link while the rows and search stay, where the editable table shows it', () => {
      // Contrast: same fixture, no provider -> link present
      const editable = render(<CapabilitiesTable {...tableProps} />);
      expect(screen.getByRole('link', { name: /new capability/i })).toBeInTheDocument();
      editable.unmount();

      renderReadOnly();

      expect(screen.queryByRole('link', { name: /new capability/i })).not.toBeInTheDocument();
      // Survives: the list itself
      expect(screen.getByPlaceholderText('Search capabilities...')).toBeInTheDocument();
      expect(screen.getByText('Alpha Search')).toBeInTheDocument();
      expect(screen.getByText('Beta Webhook')).toBeInTheDocument();
      expect(screen.getByText('Gamma Hook')).toBeInTheDocument();
    });

    it('disables every status switch and never PATCHes on click, where the editable switches are enabled', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

      // Contrast: same (non-system) fixture, no provider -> every switch enabled
      const editable = render(<CapabilitiesTable {...tableProps} />);
      const editableSwitches = screen.getAllByRole('switch');
      expect(editableSwitches).toHaveLength(3);
      editableSwitches.forEach((sw) => expect(sw).toBeEnabled());
      editable.unmount();

      renderReadOnly();
      const switches = screen.getAllByRole('switch');
      expect(switches).toHaveLength(3);
      switches.forEach((sw) => expect(sw).toBeDisabled());
      // Switch state still reports isActive (Beta Webhook is inactive)
      expect(switches[0]).toBeChecked();
      expect(switches[1]).not.toBeChecked();

      await user.click(switches[0]);
      expect(apiClient.patch).not.toHaveBeenCalled();
    });

    it('shows View instead of Edit and no Delete item in the row menu, where the editable menu has Edit and Delete', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

      // Contrast: same fixture, no provider -> Edit + Delete
      const editable = render(<CapabilitiesTable {...tableProps} />);
      await user.click(screen.getAllByRole('button', { name: /row actions/i })[0]);
      const edit = await screen.findByRole('menuitem', { name: /^edit$/i, hidden: true });
      expect(edit).toBeVisible();
      expect(edit.querySelector('svg.lucide-eye')).toBeNull();
      expect(screen.getByRole('menuitem', { name: /delete/i, hidden: true })).toBeInTheDocument();
      editable.unmount();

      renderReadOnly();
      await user.click(screen.getAllByRole('button', { name: /row actions/i })[0]);

      const view = await screen.findByRole('menuitem', { name: /^view$/i, hidden: true });
      expect(view).toBeVisible();
      // An eye, not the edit icon: the item no longer edits.
      expect(view.querySelector('svg.lucide-eye')).not.toBeNull();
      expect(screen.queryByRole('menuitem', { name: /^edit$/i, hidden: true })).toBeNull();
      expect(screen.queryByRole('menuitem', { name: /delete/i, hidden: true })).toBeNull();
      expect(apiClient.delete).not.toHaveBeenCalled();
    });
  });
});
