/**
 * Admin Audit Logger
 *
 * Fire-and-forget writes to the AiAdminAuditLog table. Tracks admin
 * configuration changes across agents, workflows, capabilities, knowledge,
 * settings, and webhooks.
 *
 * Follows the same pattern as `lib/orchestration/mcp/audit-logger.ts`.
 */

import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { getTenantContext } from '@/lib/tenancy/context';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface AdminAuditEntry {
  userId: string | null;
  action: string; // e.g. "agent.create", "workflow.update", "settings.update"
  entityType: string; // "agent", "workflow", "capability", "knowledge_document", "settings", "webhook"
  entityId?: string | null;
  entityName?: string | null;
  changes?: Record<string, { from: unknown; to: unknown }> | null;
  metadata?: Record<string, unknown> | null;
  clientIp?: string | null;
  /**
   * The support session this action was made in (§121 t-825). Leave it out:
   * {@link logAdminAction} reads it from the tenant context. Only a caller
   * that acts on a support session from OUTSIDE one passes it — the switch
   * route's `support.enter`, which does not enter the org it switches to.
   */
  support?: AuditSupportStamp;
  /**
   * The org whose data this action changed, when the route acts on an org it
   * is not inside (t-1005): a platform admin changing an org's caps from the
   * install org, or with an admin API key. `null` says the action belongs to
   * no org's history. Leave it out everywhere else: {@link logAdminAction}
   * takes the org from the tenant context.
   */
  actingOrgId?: string | null;
}

/** The grant an audit row was made under, and the org it was made in. */
export interface AuditSupportStamp {
  grantId: string;
  orgId: string;
}

// ─── Secret sanitisation ────────────────────────────────────────────────────

/**
 * Matches field names that are likely secrets. `key`/`token` must END the field
 * name (optionally `s`-pluralised, or suffixed with `Hash`/`Hashes`) so that
 * credential digests like `keyHash` / `tokenHash` are redacted while non-secret
 * fields such as `apiKeyCount` or `tokenizeInput` are not. Longer words
 * (`password`, `secret`, `credential`) match anywhere — so `passwordHash` /
 * `secretHash` are already covered. `hash` is deliberately NOT matched on its
 * own: fields like `fileHash` / `contentHash` / `subjectEmailHash` are non-secret
 * dedup/correlation digests that should stay visible in an audit diff (issue
 * #388 — the credential digest that motivated this is `keyHash`).
 */
// The end anchor is kept INSIDE the `(?:…$)` group so it clearly binds only to
// the `key`/`token` branch (password/secret/credential match anywhere) — a bare
// top-level `$` reads as anchoring the whole alternation (CodeQL
// js/regex/missing-regexp-anchor).
const SECRET_PATTERN = /password|secret|credential|(?:key|token)(?:(?:s|hash(?:es)?)?$)/i;

/** The words that name a secret wherever they appear; the rest of the pattern is the key/token suffix. */
const SECRET_WORD = /password|secret|credential/i;

/**
 * Whether `field` holding `values` is redacted. The key/token suffix also
 * names counts, prices and limits — `maxTokens`, `inputTokens`,
 * `inputCostPerMillionTokens`, `rateLimitPerKey` — and every such column is a
 * number, while every credential it names (`apiKey`, `refreshToken`,
 * `leaseToken`) is a string. So under the suffix rule a number (or `null`) is
 * shown and anything else is redacted. Before §136 t-1064 every price and
 * token limit in an audit diff was stored as `[REDACTED]`. The words
 * (`password`, `secret`, `credential`) redact whatever the value.
 */
function isRedacted(field: string, ...values: unknown[]): boolean {
  if (!SECRET_PATTERN.test(field)) return false;
  if (SECRET_WORD.test(field)) return true;
  return !values.every((v) => v === null || (typeof v === 'number' && Number.isFinite(v)));
}

function sanitizeChanges(
  changes: Record<string, { from: unknown; to: unknown }> | null | undefined
): Record<string, { from: unknown; to: unknown }> | null {
  if (!changes) return null;

  const sanitized: Record<string, { from: unknown; to: unknown }> = {};
  for (const [field, diff] of Object.entries(changes)) {
    if (isRedacted(field, diff.from, diff.to)) {
      sanitized[field] = { from: '[REDACTED]', to: '[REDACTED]' };
    } else {
      sanitized[field] = {
        from: sanitizeMetadataValue(diff.from),
        to: sanitizeMetadataValue(diff.to),
      };
    }
  }
  return sanitized;
}

function sanitizeMetadataValue(value: unknown): unknown {
  // A Date has no own enumerable keys, so walking it as an object stored `{}`
  // for every date in an audit diff (found in §136 t-1064).
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeMetadataValue);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isRedacted(key, v) ? '[REDACTED]' : sanitizeMetadataValue(v);
    }
    return out;
  }
  return value;
}

function sanitizeMetadata(
  metadata: Record<string, unknown> | null | undefined
): Record<string, unknown> | null {
  if (!metadata) return null;
  return sanitizeMetadataValue(metadata) as Record<string, unknown>;
}

// ─── Diff utility ───────────────────────────────────────────────────────────

/**
 * Compute a shallow diff of changed fields between two objects.
 * Only includes fields that actually changed. Returns null if no changes.
 *
 * `options.ignoreKeys` skips the listed keys entirely — useful when one or
 * both sides include columns that always differ (e.g. Prisma's `@updatedAt`
 * bumps on every `update()` call so it would otherwise mark every PATCH as
 * a change) or asymmetric relation arrays (e.g. one side fetched with
 * `include`, the other without).
 */
export function computeChanges(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  options?: { ignoreKeys?: Iterable<string> }
): Record<string, { from: unknown; to: unknown }> | null {
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  const ignore = options?.ignoreKeys ? new Set(options.ignoreKeys) : null;

  const allKeys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of allKeys) {
    if (ignore?.has(key)) continue;
    try {
      const a = JSON.stringify(before[key]);
      const b = JSON.stringify(after[key]);
      if (a !== b) {
        changes[key] = { from: before[key], to: after[key] };
      }
    } catch {
      // Non-serializable value (circular ref, BigInt, etc.) — record as changed
      changes[key] = { from: '[unserializable]', to: '[unserializable]' };
    }
  }

  return Object.keys(changes).length > 0 ? changes : null;
}

// ─── Logger ─────────────────────────────────────────────────────────────────

/**
 * The support session the current call stack runs in, as an audit stamp — or
 * `null` outside one. Read synchronously when the action is logged, not when
 * the fire-and-forget write settles, so the stamp is the request's whatever
 * the write's promise chain does with the async context.
 */
function supportStampFromContext(): AuditSupportStamp | null {
  const context = getTenantContext();
  if (context?.source !== 'support' || !context.support || !context.orgId) return null;
  return { grantId: context.support.grantId, orgId: context.orgId };
}

/**
 * The org whose history a row belongs to (t-1005): the org whose data the
 * action changed. In order —
 *
 * 1. the caller's explicit `actingOrgId`, for a route acting on an org it may
 *    be outside of (`/admin/orgs/[id]`, the support grants, a backup's scope);
 * 2. the support stamp's org: a support session's, or the one `support.enter`
 *    names, which is the org entered;
 * 3. the org the call stack runs in — the org every tenant-owned write in it
 *    lands in. A system scope names none. With no context at all, the install
 *    org: at `single` that is what the data layer reads, and at `multi` the
 *    only caller with none is an unbound admin API key, which acts as the
 *    install org (owner ruling, 2026-10-02; see `withAdminAuth`).
 *
 * A route whose surface is platform-tier is not treated differently: most of
 * them change the entered org's own rows (clearing its conversations,
 * force-failing its run), which belong in its history. The ones that change
 * shared settings are refused outside the install org, so they land in the
 * vendor's own history.
 *
 * Read synchronously when the action is logged, as the support stamp is.
 */
function actingOrgFor(entry: AdminAuditEntry, support: AuditSupportStamp | null): string | null {
  if (entry.actingOrgId !== undefined) return entry.actingOrgId;
  if (support) return support.orgId;
  const context = getTenantContext();
  return context ? context.orgId : INSTALL_ORG_ID;
}

/**
 * Log an admin action. Fire-and-forget — never throws to the caller.
 *
 * Each row names the org whose history it belongs to (`actingOrgId`, t-1005;
 * the rule is `actingOrgFor`), so an org can be shown its own admin history
 * (`listOrgAuditLog`).
 *
 * Inside a support session (§121 t-825) the row is also stamped with the grant
 * and the org from the tenant context, so every caller's row names the support
 * actor's grant without the caller knowing a support session exists.
 */
export function logAdminAction(entry: AdminAuditEntry): void {
  void prisma.aiAdminAuditLog.create({ data: adminAuditLogData(entry) }).catch((err: unknown) => {
    logger.error('Failed to write admin audit log', {
      error: err instanceof Error ? err.message : String(err),
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
    });
  });
}

/**
 * The row {@link logAdminAction} writes, for a caller that writes it itself
 * inside its own transaction (#1248): stamped with the acting org and any
 * support session exactly as `logAdminAction` stamps it. The row then lands
 * only if the change it records commits, through the caller's client. Call it
 * where the action is taken, as both stamps are read from the tenant context
 * synchronously.
 */
export function adminAuditLogData(
  entry: AdminAuditEntry
): Prisma.AiAdminAuditLogUncheckedCreateInput {
  const support = entry.support ?? supportStampFromContext();
  const actingOrgId = actingOrgFor(entry, support);
  const changes = sanitizeChanges(entry.changes);
  const metadata = sanitizeMetadata(entry.metadata);
  return {
    userId: entry.userId,
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId ?? null,
    entityName: entry.entityName ?? null,
    changes: changes === null ? Prisma.JsonNull : (changes as Prisma.InputJsonValue),
    metadata: metadata === null ? Prisma.JsonNull : (metadata as Prisma.InputJsonValue),
    clientIp: entry.clientIp ?? null,
    supportGrantId: support?.grantId ?? null,
    supportOrgId: support?.orgId ?? null,
    actingOrgId,
  };
}

// ─── Conversation access helper ─────────────────────────────────────────────

/**
 * Convenience wrapper for logging conversation accesses with the
 * consistent metadata shape that downstream queries depend on:
 *
 *   metadata.accessBasis           — 'owner' | 'shared' | 'system'
 *   metadata.conversationOwnerId   — the end user who owns the row, or
 *                                    `null` for a system-owned inbound thread
 *
 * Together with `userId` (the calling admin) these two keys answer the
 * compliance-team question "which conversations that weren't theirs did
 * admin X view this month?" via a single query — `WHERE action LIKE
 * 'conversation.%' AND metadata->>'accessBasis' <> 'owner'`.
 *
 * **Owner accesses skip logging by convention.** This helper writes a
 * row for `'shared'` and `'system'` accesses — routine self-access would
 * flood the audit log without adding signal. The function silently no-ops
 * on `basis === 'owner'` so callers don't need a branch.
 *
 * `'system'` is logged for the same reason as `'shared'`, and arguably a
 * stronger one: an inbound thread carries the messages of someone with no
 * account here, who cannot check the log themselves.
 *
 * The `extra` metadata object is merged into the persisted JSON
 * alongside the access-basis keys; callers use it to carry route-
 * specific context (e.g. `{ format: 'json', messageCount }` for the
 * provenance routes).
 */
export function logConversationAccess(params: {
  adminUserId: string;
  conversationId: string;
  conversationTitle: string | null;
  conversationOwnerId: string | null;
  /** `'owner'` accesses are intentionally not logged — see fn docstring. */
  accessBasis: 'owner' | 'shared' | 'system';
  /** Route-level action name, e.g. `'conversation.messages_viewed'`. */
  action: string;
  /** Optional additional metadata — merged into the persisted JSON. */
  extra?: Record<string, unknown>;
  clientIp?: string | null;
}): void {
  if (params.accessBasis === 'owner') return;
  logAdminAction({
    userId: params.adminUserId,
    action: params.action,
    entityType: 'conversation',
    entityId: params.conversationId,
    entityName: params.conversationTitle,
    metadata: {
      accessBasis: params.accessBasis,
      conversationOwnerId: params.conversationOwnerId,
      ...params.extra,
    },
    clientIp: params.clientIp ?? null,
  });
}
