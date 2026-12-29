/**
 * Tests: who may give an MCP key a custom scope (t-1278)
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/admin-viewer', () => ({ administersPlatform: vi.fn() }));

import { assertKeyScopesAllowed } from '@/lib/orchestration/mcp/key-scopes';
import { administersPlatform } from '@/lib/auth/admin-viewer';
import { ValidationError } from '@/lib/api/errors';
import type { AuthorizationPrincipal } from '@/lib/auth/authorization';
import { ALL_MCP_SCOPES } from '@/types/mcp';

const caller: AuthorizationPrincipal = {
  userId: 'u',
  role: 'USER',
  credential: 'session',
  orgId: 'cmorg0000000000000000orgb',
  orgRole: 'ADMIN',
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(administersPlatform).mockResolvedValue(false);
});

describe('assertKeyScopesAllowed', () => {
  it('passes the built-in scopes, and a save that names none, without asking anyone', async () => {
    await expect(assertKeyScopesAllowed(caller, ALL_MCP_SCOPES)).resolves.toBeUndefined();
    await expect(assertKeyScopesAllowed(caller, undefined)).resolves.toBeUndefined();
    expect(administersPlatform).not.toHaveBeenCalled();
  });

  it('refuses an org admin a custom scope, naming only the one they added', async () => {
    const attempt = assertKeyScopesAllowed(caller, ['held:one', 'billing:write'], ['held:one']);
    await expect(attempt).rejects.toBeInstanceOf(ValidationError);
    await expect(attempt).rejects.toThrow(/\(billing:write\)/);
  });

  it('lets an org admin keep or drop one the key already holds', async () => {
    await expect(assertKeyScopesAllowed(caller, ['held:one'], ['held:one'])).resolves.toBe(
      undefined
    );
    await expect(assertKeyScopesAllowed(caller, ['tools:list'], ['held:one'])).resolves.toBe(
      undefined
    );
  });

  it('lets a platform admin add any', async () => {
    vi.mocked(administersPlatform).mockResolvedValue(true);
    await expect(assertKeyScopesAllowed(caller, ['billing:write'])).resolves.toBeUndefined();
  });
});
