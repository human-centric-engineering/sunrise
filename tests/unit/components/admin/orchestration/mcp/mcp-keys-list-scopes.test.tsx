// @vitest-environment happy-dom

/**
 * McpKeysList: a key's scopes, on create and on edit (t-1278)
 *
 * @see components/admin/orchestration/mcp/key-scope-fields.tsx
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { McpKeysList } from '@/components/admin/orchestration/mcp/mcp-keys-list';
import { apiClient, APIClientError } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';

vi.mock('@/lib/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/client')>()),
  apiClient: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));

const KEY = {
  id: 'key-1',
  name: 'Claude Desktop',
  keyPrefix: 'smcp_abc',
  scopes: ['tools:list', 'tools:execute'],
  isActive: true,
  expiresAt: null,
  lastUsedAt: null,
  rateLimitOverride: null,
  createdAt: '2026-04-01T00:00:00.000Z',
  creator: { name: 'Admin', email: 'admin@test.com' },
  version: '"v1"',
};
const HOLDER = { ...KEY, scopes: ['tools:list', 'billing:write'] };

beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
});

async function openEditor(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Scopes' }));
  return within(await screen.findByRole('dialog'));
}

describe('McpKeysList scopes', () => {
  it('creates a key with the custom scopes a platform admin types, each once', async () => {
    vi.mocked(apiClient.post).mockResolvedValue({ plaintext: 'smcp_once' });
    vi.mocked(apiClient.get).mockResolvedValue([]);
    const user = userEvent.setup();
    render(<McpKeysList initialKeys={[]} canSetCustomScopes />);

    await user.click(screen.getByRole('button', { name: /create api key/i }));
    const dialog = within(await screen.findByRole('dialog'));
    await user.type(dialog.getByRole('textbox', { name: /^name/i }), 'Billing');
    await user.type(
      dialog.getByRole('textbox', { name: /custom scopes/i }),
      'billing:write, crm:read  tools:list billing:write'
    );
    await user.click(dialog.getByRole('button', { name: /create key/i }));

    await waitFor(() => expect(apiClient.post).toHaveBeenCalledTimes(1));
    expect(vi.mocked(apiClient.post).mock.calls[0][1]?.body).toMatchObject({
      scopes: ['tools:list', 'tools:execute', 'billing:write', 'crm:read'],
    });
  });

  it("edits a key's scopes and shows them in its row", async () => {
    vi.mocked(apiClient.patch).mockResolvedValue({
      scopes: ['tools:execute', 'billing:write'],
      version: '"v2"',
    });
    const user = userEvent.setup();
    render(<McpKeysList initialKeys={[KEY]} canSetCustomScopes />);

    const dialog = await openEditor(user);
    await user.click(dialog.getByRole('checkbox', { name: /tools:list/ }));
    await user.type(dialog.getByRole('textbox', { name: /custom scopes/i }), 'billing:write');
    await user.click(dialog.getByRole('button', { name: /save scopes/i }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(apiClient.patch).toHaveBeenCalledWith(API.ADMIN.ORCHESTRATION.mcpKeyById('key-1'), {
      body: { scopes: ['tools:execute', 'billing:write'] },
      options: { headers: { 'If-Match': '"v1"' } },
    });
    expect(screen.getByText('billing:write')).toBeInTheDocument();
    expect(screen.queryByText('tools:list')).not.toBeInTheDocument();

    // The next save is based on the version this one answered with.
    const again = await openEditor(user);
    await user.click(again.getByRole('button', { name: /save scopes/i }));
    await waitFor(() => expect(apiClient.patch).toHaveBeenCalledTimes(2));
    expect(vi.mocked(apiClient.patch).mock.calls[1][1]?.options?.headers).toEqual({
      'If-Match': '"v2"',
    });
  });

  it('keeps the dialog open with the reason when the save is refused', async () => {
    vi.mocked(apiClient.patch).mockRejectedValue(
      new APIClientError('Only a platform admin can', 'VALIDATION_ERROR', 400)
    );
    const user = userEvent.setup();
    render(<McpKeysList initialKeys={[KEY]} canSetCustomScopes />);

    const dialog = await openEditor(user);
    await user.click(dialog.getByRole('button', { name: /save scopes/i }));

    expect(await dialog.findByRole('alert')).toHaveTextContent('Only a platform admin can');
  });

  it('will not save a key with no scope', async () => {
    const user = userEvent.setup();
    render(<McpKeysList initialKeys={[{ ...KEY, scopes: ['tools:list'] }]} />);

    const dialog = await openEditor(user);
    await user.click(dialog.getByRole('checkbox', { name: /tools:list/ }));

    expect(dialog.getByRole('button', { name: /save scopes/i })).toBeDisabled();
  });

  it('offers an org admin no custom scopes, but shows one the key holds and keeps it', async () => {
    vi.mocked(apiClient.patch).mockResolvedValue({ scopes: HOLDER.scopes, version: '"v2"' });
    const user = userEvent.setup();
    const { unmount } = render(<McpKeysList initialKeys={[KEY]} />);
    const without = await openEditor(user);
    expect(without.queryByRole('textbox', { name: /custom scopes/i })).not.toBeInTheDocument();
    unmount();

    render(<McpKeysList initialKeys={[HOLDER]} />);
    const dialog = await openEditor(user);
    const field = dialog.getByRole('textbox', { name: /custom scopes/i });
    expect(field).toHaveValue('billing:write');
    expect(field).toBeDisabled();
    await user.click(dialog.getByRole('checkbox', { name: /tools:execute/ }));
    await user.click(dialog.getByRole('button', { name: /save scopes/i }));

    await waitFor(() => expect(apiClient.patch).toHaveBeenCalledTimes(1));
    expect(vi.mocked(apiClient.patch).mock.calls[0][1]?.body).toEqual({
      scopes: ['tools:list', 'tools:execute', 'billing:write'],
    });
  });
});
