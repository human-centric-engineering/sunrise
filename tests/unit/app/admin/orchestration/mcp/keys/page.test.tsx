// @vitest-environment happy-dom

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import React from 'react';

// Only the network is faked: the real parseApiResponse and server-load run.
vi.mock('@/lib/api/server-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/server-fetch')>()),
  serverFetch: vi.fn(),
}));

vi.mock('@/lib/logging', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/auth/admin-page-viewer', () => ({
  requestAdministersPlatform: vi.fn(() => Promise.resolve(false)),
}));

vi.mock('@/components/admin/orchestration/mcp/mcp-keys-list', () => ({
  McpKeysList: (props: { initialKeys: unknown[]; canSetCustomScopes: boolean }) => (
    <div
      data-testid="mcp-keys-list"
      data-count={props.initialKeys.length}
      data-custom-scopes={String(props.canSetCustomScopes)}
    />
  ),
}));

vi.mock('@/components/admin/orchestration/mcp/mcp-info-modal', () => ({
  McpInfoModal: ({ title, children }: { title: string; children: React.ReactNode }) => (
    <div data-testid="mcp-info-modal" data-title={title}>
      {children}
    </div>
  ),
}));

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    className,
  }: {
    href: string;
    children: React.ReactNode;
    className?: string;
  }) => (
    <a href={href} className={className}>
      {children}
    </a>
  ),
}));

import McpKeysPage, { metadata } from '@/app/admin/orchestration/mcp/keys/page';
import { requestAdministersPlatform } from '@/lib/auth/admin-page-viewer';
import { serverFetch } from '@/lib/api/server-fetch';
import { ServerLoadError } from '@/lib/api/server-load';
import { apiFailure, apiSuccess } from '@/tests/helpers/api';
import { logger } from '@/lib/logging';
import { API } from '@/lib/api/endpoints';

type ApiKeyRow = {
  id: string;
  name: string;
  keyPrefix: string;
  createdAt: string;
};

function makeKey(i: number): ApiKeyRow {
  return { id: `key-${i}`, name: `Key ${i}`, keyPrefix: `sk_${i}`, createdAt: '2024-01-01' };
}

describe('McpKeysPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 1. Metadata
  it('has correct title and description metadata', () => {
    expect(metadata.title).toBe('MCP API Keys · AI Orchestration');
    expect(metadata.description).toBe('Manage API keys for MCP client authentication.');
  });

  // 2. serverFetch called with correct URL
  it('calls serverFetch with MCP_KEYS endpoint and pagination query params', async () => {
    vi.mocked(serverFetch).mockResolvedValue(apiSuccess([]));

    render(await McpKeysPage());

    expect(vi.mocked(serverFetch).mock.calls[0][0]).toBe(
      `${API.ADMIN.ORCHESTRATION.MCP_KEYS}?page=1&limit=50`
    );
  });

  // 3. Happy path — passes fetched data to McpKeysList
  it('passes fetched keys to McpKeysList on happy path', async () => {
    const mockKeys: ApiKeyRow[] = [makeKey(1), makeKey(2)];

    vi.mocked(serverFetch).mockResolvedValue(apiSuccess(mockKeys));

    render(await McpKeysPage());

    const list = screen.getByTestId('mcp-keys-list');
    expect(list).toHaveAttribute('data-count', '2');
  });

  it.each([true, false])('offers custom scopes only to a platform admin (%s)', async (platform) => {
    vi.mocked(requestAdministersPlatform).mockResolvedValueOnce(platform);
    vi.mocked(serverFetch).mockResolvedValue(apiSuccess([]));

    render(await McpKeysPage());

    expect(screen.getByTestId('mcp-keys-list')).toHaveAttribute(
      'data-custom-scopes',
      String(platform)
    );
  });

  // 4. A genuinely empty list is still an empty list
  it('passes an empty array to McpKeysList when there are no keys', async () => {
    vi.mocked(serverFetch).mockResolvedValue(apiSuccess([]));

    render(await McpKeysPage());

    expect(screen.getByTestId('mcp-keys-list')).toHaveAttribute('data-count', '0');
  });

  // 5–6. A failed load is a failure, not an empty list (#518)
  it('throws to the error boundary when the keys API answers 500', async () => {
    vi.mocked(serverFetch).mockResolvedValue(apiFailure(500));

    await expect(McpKeysPage()).rejects.toBeInstanceOf(ServerLoadError);
  });

  it('throws when the keys API answers success:false', async () => {
    vi.mocked(serverFetch).mockResolvedValue(apiFailure(200));

    await expect(McpKeysPage()).rejects.toBeInstanceOf(ServerLoadError);
  });

  it('logs and throws when serverFetch rejects', async () => {
    const fetchError = new Error('Network failure');
    vi.mocked(serverFetch).mockRejectedValue(fetchError);

    await expect(McpKeysPage()).rejects.toBeInstanceOf(ServerLoadError);
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), fetchError, expect.any(Object));
  });

  it('draws no breadcrumb of its own: the header strip holds the trail (#1444)', async () => {
    vi.mocked(serverFetch).mockResolvedValue(apiSuccess([]));

    render(await McpKeysPage());

    expect(screen.queryByRole('link', { name: /AI Orchestration/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /MCP Server/i })).not.toBeInTheDocument();
  });

  it('draws no title of its own: the header strip names the page (#1444)', async () => {
    vi.mocked(serverFetch).mockResolvedValue(apiSuccess([]));

    render(await McpKeysPage());

    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
  });

  it('keeps the help behind the ⓘ in the header row (#1444)', async () => {
    vi.mocked(serverFetch).mockResolvedValue(apiSuccess([]));

    render(await McpKeysPage());

    expect(screen.getByRole('button', { name: /^About / })).toBeInTheDocument();
  });

  // 11. Subtitle paragraph rendered
  it('renders subtitle paragraph about MCP client API keys', async () => {
    vi.mocked(serverFetch).mockResolvedValue(apiSuccess([]));

    render(await McpKeysPage());

    expect(screen.getByText(/Each MCP client needs an API key/i)).toBeInTheDocument();
  });

  // 12. Large dataset (50 items) passes through in full
  it('passes full 50-item array to McpKeysList when response contains max page size', async () => {
    const largeKeys = Array.from({ length: 50 }, (_, i) => makeKey(i + 1));

    vi.mocked(serverFetch).mockResolvedValue(apiSuccess(largeKeys));

    render(await McpKeysPage());

    const list = screen.getByTestId('mcp-keys-list');
    expect(list).toHaveAttribute('data-count', '50');
  });
});
