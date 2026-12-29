/**
 * Who may give an MCP key a custom scope (t-1278).
 *
 * The four built-in scopes (`ALL_MCP_SCOPES`) say which methods a key may
 * call. Any other name is a custom scope: it means something only because the
 * platform set it as an exposed tool's `requiresScope`, to keep that tool from
 * keys that were not given it. Org admins mint and edit their own keys, so
 * only someone who administers the platform may give one a custom scope;
 * otherwise a customer org could let itself in. An org admin may keep one its
 * key already holds, or take it away, but not make such a key last longer than
 * it was given for ({@link assertKeyLifeAllowed}).
 */
import { ValidationError } from '@/lib/api/errors';
import { administersPlatform } from '@/lib/auth/admin-viewer';
import type { AuthorizationPrincipal } from '@/lib/auth/authorization';
import { recordVersion } from '@/lib/api/record-version';
import { customMcpScopes } from '@/types/mcp';

/**
 * The version of a key's scopes. A save replaces the whole list, so it names
 * the one it was loaded at (`lib/api/record-version.ts`): without that, an
 * open page would undo a scope given or taken away since.
 */
export function keyScopesVersion(key: { scopes: readonly string[] }): string {
  return recordVersion({ scopes: key.scopes });
}

/**
 * Refuse scopes this caller may not give a key. `held` is what the key has
 * now, on an edit; absent on a create.
 */
export async function assertKeyScopesAllowed(
  principal: AuthorizationPrincipal,
  scopes: readonly string[] | undefined,
  held: readonly string[] = []
): Promise<void> {
  const added = customMcpScopes(scopes ?? []).filter((scope) => !held.includes(scope));
  if (added.length === 0) return;
  if (await administersPlatform(principal)) return;
  throw new ValidationError(
    `Only a platform admin can give a key a custom scope (${added.join(', ')}).`,
    { scopes: ['Custom scopes are given by a platform admin'] }
  );
}

/**
 * Refuse to bring back, or to give longer, a key that holds a custom scope,
 * unless the caller administers the platform: revoking the key and letting it
 * expire are how the platform takes the scope back. `scopes` is what the key
 * will hold after the save, so an admin who drops the custom ones may go on.
 */
export async function assertKeyLifeAllowed(
  principal: AuthorizationPrincipal,
  existing: { scopes: readonly string[]; isActive: boolean; expiresAt: Date | null },
  change: { scopes?: readonly string[]; isActive?: boolean; expiresAt?: Date | null }
): Promise<void> {
  const revives = change.isActive === true && !existing.isActive;
  const extendsLife =
    change.expiresAt !== undefined &&
    existing.expiresAt !== null &&
    (change.expiresAt === null || change.expiresAt > existing.expiresAt);
  if (!revives && !extendsLife) return;
  const custom = customMcpScopes(change.scopes ?? existing.scopes);
  if (custom.length === 0) return;
  if (await administersPlatform(principal)) return;
  throw new ValidationError(
    `Only a platform admin can reactivate or extend a key that holds a custom scope (${custom.join(', ')}).`,
    { [revives ? 'isActive' : 'expiresAt']: ['This key holds a custom scope'] }
  );
}
