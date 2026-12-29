/**
 * MCP Server Validation Schemas
 *
 * Zod schemas for all MCP server operations including settings management,
 * tool exposure, resource configuration, API key management, and audit queries.
 */

import { z } from 'zod';
import {
  paginationQuerySchema,
  cuidSchema,
  queryBooleanSchema,
  capabilityScopeSchema,
} from '@/lib/validations/common';
import { ALL_MCP_SCOPES, McpScope } from '@/types/mcp';

// ============================================================================
// Shared
// ============================================================================

/**
 * MCP tool name: lowercase letters, digits and underscores, starting with a
 * letter.
 *
 * Exported so the capability PATCH route can check whether a name it is about
 * to displace is even legal to pin into `customName` (#509).
 */
export const mcpToolNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[a-z][a-z0-9_]*$/,
    'Tool name must start with a lowercase letter and contain only lowercase letters, digits, and underscores'
  );

/**
 * One scope name: printable ASCII with no space, `"` or `\`, as OAuth 2 spells
 * a scope token, and no comma, which the key form splits a list on.
 */
const SCOPE_TOKEN = /^[\x21\x23-\x2B\x2D-\x5B\x5D-\x7E]+$/;
const SCOPE_TOKEN_MESSAGE = 'A scope is one word: letters, digits and symbols such as : - _ .';

/**
 * A scope an MCP key can hold: one of the built-in four, or a custom one that
 * an exposed tool's `requiresScope` asks for (t-1278). Any well-formed name
 * parses; who may give a key a custom one is `assertKeyScopesAllowed`'s to say.
 */
const mcpScopeSchema = z.string().trim().min(1).max(100).regex(SCOPE_TOKEN, SCOPE_TOKEN_MESSAGE);

/** A key's scopes: at least one, each once. */
function keyScopesOf<T extends z.ZodType<string>>(scope: T) {
  return z
    .array(scope)
    .min(1, 'At least one scope is required')
    .max(50, 'At most 50 scopes')
    .refine((arr) => new Set(arr).size === arr.length, 'Duplicate scopes are not allowed');
}

/** The scope a tool asks for: a name a key can hold, or none (`null`, or left blank). */
const requiresScopeSchema = z
  .string()
  .trim()
  .max(100)
  .refine((v) => v === '' || SCOPE_TOKEN.test(v), SCOPE_TOKEN_MESSAGE)
  .transform((v) => (v === '' ? null : v))
  .nullable()
  .optional();

/**
 * Application-level scope carrier stored on an MCP key (`McpApiKey.scope`).
 * The shared `capabilityScopeSchema` contract (flat string→string map mirroring
 * `CapabilityContext.scope`), aliased for MCP call sites. Distinct from
 * `mcpScopeSchema` above (the names a key is allowed by). Validates the
 * admin-supplied value on create/update and re-validates the persisted JSON
 * column when read back at auth time — the stored value is never trusted raw.
 */
export const mcpKeyScopeSchema = capabilityScopeSchema;

// ============================================================================
// MCP Server Config (Singleton Settings)
// ============================================================================

/**
 * Update MCP server config (PATCH /api/v1/admin/orchestration/mcp/settings)
 *
 * **`.strict()`, so an unknown key is a 400 rather than a silent drop** (§39
 * t-718). A plain `z.object` STRIPS what it does not declare, which made the
 * `maxSessionsPerKey` removal invisible in the case that matters: a fork's
 * settings form PATCHes the whole object, so `{ globalRateLimit: 70,
 * maxSessionsPerKey: 10 }` parsed to `{ globalRateLimit: 70 }`, returned 200, and
 * discarded the field. The `.refine` below only fires when the removed field is
 * the SOLE field — the least likely shape — so the removal announced itself
 * exactly where nobody was looking.
 *
 * That is the failure this repo keeps paying for: a change a caller cannot
 * observe. Strict costs a fork one 400 at upgrade time and tells it precisely
 * which key to drop; the same reasoning made the §108 t-713 org retention slice
 * strict. It also catches a typo — `globalRatelimit` used to be accepted and
 * ignored.
 */
export const updateMcpSettingsSchema = z
  .object({
    isEnabled: z.boolean().optional(),
    serverName: z.string().trim().min(1).max(100).optional(),
    serverVersion: z.string().trim().min(1).max(20).optional(),
    globalRateLimit: z.number().int().min(1).max(10000).optional(),
    auditRetentionDays: z.number().int().min(0).max(3650).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, {
    message: 'At least one field must be provided',
  });

export type UpdateMcpSettings = z.infer<typeof updateMcpSettingsSchema>;

// ============================================================================
// Exposed Tools
// ============================================================================

/** Annotation fields shared by create + update. All optional / nullable. */
const toolAnnotationFields = {
  customTitle: z.string().trim().max(100).nullable().optional(),
  readOnlyHint: z.boolean().nullable().optional(),
  destructiveHint: z.boolean().nullable().optional(),
  idempotentHint: z.boolean().nullable().optional(),
  openWorldHint: z.boolean().nullable().optional(),
};

/**
 * Create exposed tool (POST /api/v1/admin/orchestration/mcp/tools)
 */
export const createExposedToolSchema = z.object({
  capabilityId: cuidSchema,
  isEnabled: z.boolean().default(false),
  customName: mcpToolNameSchema.nullable().optional(),
  customDescription: z.string().trim().max(5000).nullable().optional(),
  rateLimitPerKey: z.number().int().min(1).max(10000).nullable().optional(),
  requiresScope: requiresScopeSchema,
  ...toolAnnotationFields,
});

export type CreateExposedTool = z.infer<typeof createExposedToolSchema>;

/**
 * Update exposed tool (PATCH /api/v1/admin/orchestration/mcp/tools/:id)
 */
export const updateExposedToolSchema = z
  .object({
    isEnabled: z.boolean().optional(),
    customName: mcpToolNameSchema.nullable().optional(),
    customDescription: z.string().trim().max(5000).nullable().optional(),
    rateLimitPerKey: z.number().int().min(1).max(10000).nullable().optional(),
    requiresScope: requiresScopeSchema,
    ...toolAnnotationFields,
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: 'At least one field must be provided',
  });

export type UpdateExposedTool = z.infer<typeof updateExposedToolSchema>;

/**
 * List exposed tools query (GET /api/v1/admin/orchestration/mcp/tools)
 */
export const listExposedToolsQuerySchema = z.object({
  ...paginationQuerySchema.shape,
  isEnabled: queryBooleanSchema.optional(),
});

export type ListExposedToolsQuery = z.infer<typeof listExposedToolsQuerySchema>;

// ============================================================================
// Exposed Resources
// ============================================================================

/**
 * `resourceType` — FORMAT only. Membership is checked at the route, not here.
 *
 * This used to be `z.enum([...McpResourceType])`, which is why a fork could not
 * create a resource of its own type without editing core (#563). Whether a type
 * is usable is not a fact about a constant: it is whether a handler is
 * registered for it, which includes handlers a fork adds via
 * `registerMcpResourceHandler`. So the create route calls
 * `isDispatchableMcpResourceType()` — a check that is strictly stronger than the
 * old enum, because it also rejects a core type whose handler has gone missing.
 *
 * It cannot happen here: this module is imported by `'use client'` components
 * (`mcp-resources-list.tsx` and friends), and the registry reaches
 * `lib/app/mcp-resources.ts` and therefore whatever a fork imports there. That
 * is a server module graph. Keeping membership at the route keeps it out of the
 * client bundle — the realm split of #462.
 */
const resourceTypeSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9_]*$/, 'resourceType must be lower snake_case');

/**
 * Create exposed resource (POST /api/v1/admin/orchestration/mcp/resources)
 */
export const createExposedResourceSchema = z.object({
  // Scheme FORMAT only — which schemes are allowed is decided at the route by
  // `isAllowedMcpResourceUri()`, because a fork contributes its own
  // (`hub://projects/{id}/plan`) through `registerMcpResourceHandler`. Same
  // realm reason as `resourceTypeSchema` above.
  uri: z
    .string()
    .min(1)
    .max(500)
    .regex(/^[a-z][a-z0-9+.-]*:\/\/.+/i, 'URI must be <scheme>://<path>'),
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().min(1).max(5000),
  mimeType: z.string().min(1).max(100).default('application/json'),
  resourceType: resourceTypeSchema,
  isEnabled: z.boolean().default(false),
  handlerConfig: z.record(z.string(), z.unknown()).nullable().optional(),
});

export type CreateExposedResource = z.infer<typeof createExposedResourceSchema>;

/**
 * Update exposed resource (PATCH /api/v1/admin/orchestration/mcp/resources/:id)
 */
export const updateExposedResourceSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    description: z.string().trim().min(1).max(5000).optional(),
    mimeType: z.string().min(1).max(100).optional(),
    isEnabled: z.boolean().optional(),
    handlerConfig: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: 'At least one field must be provided',
  });

export type UpdateExposedResource = z.infer<typeof updateExposedResourceSchema>;

/**
 * List exposed resources query (GET /api/v1/admin/orchestration/mcp/resources)
 */
export const listExposedResourcesQuerySchema = z.object({
  ...paginationQuerySchema.shape,
  isEnabled: queryBooleanSchema.optional(),
  resourceType: resourceTypeSchema.optional(),
});

export type ListExposedResourcesQuery = z.infer<typeof listExposedResourcesQuerySchema>;

// ============================================================================
// Exposed Prompts
// ============================================================================

/**
 * MCP prompt name: lowercase letters, digits, underscores, hyphens, starting
 * with a letter. Matches the MCP spec name shape. Immutable post-create.
 */
const mcpPromptNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[a-z][a-z0-9_-]*$/,
    'Prompt name must start with a lowercase letter and contain only lowercase letters, digits, underscores, and hyphens'
  );

/**
 * Single argument spec for an MCP prompt. Limited to 20 entries per prompt
 * (cross-validated in the parent schema). `name` mirrors the prompt-name
 * shape so MCP client UIs render them consistently as identifiers.
 */
const mcpPromptArgumentSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(
      /^[a-z][a-z0-9_]*$/,
      'Argument name must start with a lowercase letter and contain only lowercase letters, digits, and underscores'
    ),
  description: z.string().trim().min(1).max(500),
  required: z.boolean().default(false),
});

export type McpPromptArgumentSpec = z.infer<typeof mcpPromptArgumentSchema>;

/**
 * Create exposed prompt (POST /api/v1/admin/orchestration/mcp/prompts).
 *
 * `name` is immutable post-create — renames are not exposed in the update
 * schema because they silently break every client that has bookmarked or
 * stored the prompt.
 */
export const createPromptSchema = z.object({
  name: mcpPromptNameSchema,
  description: z.string().trim().min(1).max(5000),
  template: z.string().min(1).max(10_000),
  argumentsSpec: z
    .array(mcpPromptArgumentSchema)
    .max(20, 'Max 20 arguments per prompt')
    .default([]),
  isEnabled: z.boolean().default(true),
});

export type CreatePrompt = z.infer<typeof createPromptSchema>;

/**
 * Update exposed prompt (PATCH /api/v1/admin/orchestration/mcp/prompts/:id).
 * `name` is deliberately not updatable — see createPromptSchema.
 */
export const updatePromptSchema = z
  .object({
    description: z.string().trim().min(1).max(5000).optional(),
    template: z.string().min(1).max(10_000).optional(),
    argumentsSpec: z.array(mcpPromptArgumentSchema).max(20).optional(),
    isEnabled: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: 'At least one field must be provided',
  });

export type UpdatePrompt = z.infer<typeof updatePromptSchema>;

/** List prompts query (GET /api/v1/admin/orchestration/mcp/prompts). */
export const listPromptsQuerySchema = z.object({
  ...paginationQuerySchema.shape,
  isEnabled: queryBooleanSchema.optional(),
});

export type ListPromptsQuery = z.infer<typeof listPromptsQuerySchema>;

// ============================================================================
// API Keys
// ============================================================================

/**
 * Create an MCP API key with built-in scopes only.
 *
 * Not what core's own route parses with: an app that makes keys on a route of
 * its own may use this, and a custom scope is a platform admin's to give, so
 * it stays refused here. See {@link createApiKeyWithCustomScopesSchema}.
 */
export const createApiKeySchema = z.object({
  name: z.string().trim().min(1).max(100),
  scopes: keyScopesOf(z.enum(McpScope)),
  expiresAt: z.coerce
    .date()
    .min(new Date(), 'Expiration must be in the future')
    .nullable()
    .optional(),
  rateLimitOverride: z.number().int().min(1).max(10000).nullable().optional(),
  scope: mcpKeyScopeSchema.nullable().optional(),
});

export type CreateApiKey = z.infer<typeof createApiKeySchema>;

/**
 * Create MCP API key (POST /api/v1/admin/orchestration/mcp/keys): as above,
 * and custom scopes parse too. A route that uses it MUST call
 * `assertKeyScopesAllowed()` (`lib/orchestration/mcp/key-scopes.ts`), or
 * whoever it admits can open a tool the platform restricted (t-1278).
 */
export const createApiKeyWithCustomScopesSchema = z.object({
  ...createApiKeySchema.shape,
  scopes: keyScopesOf(mcpScopeSchema),
});

const updateApiKeyFields = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  isActive: z.boolean().optional(),
  expiresAt: z.coerce.date().nullable().optional(),
  rateLimitOverride: z.number().int().min(1).max(10000).nullable().optional(),
  scope: mcpKeyScopeSchema.nullable().optional(),
});

/**
 * Update an MCP API key, its scopes excepted: an app's own route may use this.
 * One that lets a key be reactivated or its expiry changed calls
 * `assertKeyLifeAllowed()` (`lib/orchestration/mcp/key-scopes.ts`) first, or a
 * customer can bring back a key the platform revoked (t-1278).
 */
export const updateApiKeySchema = updateApiKeyFields.refine((v) => Object.keys(v).length > 0, {
  message: 'At least one field must be provided',
});

export type UpdateApiKey = z.infer<typeof updateApiKeySchema>;

/**
 * Update MCP API key (PATCH /api/v1/admin/orchestration/mcp/keys/:id): as
 * above, and the key's scopes, custom ones included. A route that uses it MUST
 * call `assertKeyScopesAllowed()`, as {@link createApiKeyWithCustomScopesSchema},
 * and `assertKeyLifeAllowed()`, as {@link updateApiKeySchema}.
 */
export const updateApiKeyWithScopesSchema = z
  .object({ ...updateApiKeyFields.shape, scopes: keyScopesOf(mcpScopeSchema).optional() })
  .refine((v) => Object.keys(v).length > 0, {
    message: 'At least one field must be provided',
  });

/**
 * Rotate MCP API key (POST /api/v1/admin/orchestration/mcp/keys/:id/rotate)
 *
 * Generates new key material. The plaintext is returned once and never stored.
 * Optionally update the key's expiry at rotation time.
 */
export const mcpApiKeyRotateSchema = z.object({
  expiresAt: z.coerce
    .date()
    .refine((d) => d > new Date(), { message: 'expiresAt must be in the future' })
    .nullable()
    .optional(),
});

export type McpApiKeyRotate = z.infer<typeof mcpApiKeyRotateSchema>;

/**
 * List API keys query (GET /api/v1/admin/orchestration/mcp/keys)
 */
export const listApiKeysQuerySchema = z.object({
  ...paginationQuerySchema.shape,
  isActive: queryBooleanSchema.optional(),
});

export type ListApiKeysQuery = z.infer<typeof listApiKeysQuerySchema>;

// ============================================================================
// Audit Log
// ============================================================================

/**
 * Query audit logs (GET /api/v1/admin/orchestration/mcp/audit)
 */
export const mcpAuditQuerySchema = z.object({
  ...paginationQuerySchema.shape,
  method: z.string().max(50).optional(),
  toolSlug: z.string().max(100).optional(),
  apiKeyId: cuidSchema.optional(),
  responseCode: z.enum(['success', 'error', 'rate_limited']).optional(),
  dateFrom: z.coerce.date().optional(),
  dateTo: z.coerce.date().optional(),
});

export type McpAuditQuery = z.infer<typeof mcpAuditQuerySchema>;

// ============================================================================
// JSON-RPC Validation
// ============================================================================

/**
 * Validate incoming JSON-RPC 2.0 request envelope.
 * This validates the structure only — method-specific params are
 * validated by individual handlers.
 */
export const jsonRpcRequestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1).max(100),
  params: z.record(z.string(), z.unknown()).optional(),
});

/**
 * Validate MCP tools/call params
 */
export const mcpToolCallParamsSchema = z.object({
  name: z.string().min(1).max(100),
  arguments: z.record(z.string(), z.unknown()).optional(),
});

/**
 * Validate MCP resources/read params
 */
export const mcpResourceReadParamsSchema = z.object({
  uri: z.string().min(1).max(500),
});

/**
 * Validate MCP prompts/get params
 */
export const mcpPromptGetParamsSchema = z.object({
  name: z.string().min(1).max(100),
  arguments: z.record(z.string(), z.unknown()).optional(),
});

// ============================================================================
// Admin UI Response Schemas
// ============================================================================

/** MCP settings response — used by mcp-dashboard */
export const mcpSettingsResponseSchema = z.object({
  isEnabled: z.boolean(),
  serverName: z.string(),
  serverVersion: z.string(),
  globalRateLimit: z.number(),
  auditRetentionDays: z.number(),
});
export type McpSettingsResponse = z.infer<typeof mcpSettingsResponseSchema>;

/** Exposed resource row — used by mcp-resources-list */
export const resourceRowSchema = z.object({
  id: z.string(),
  uri: z.string(),
  name: z.string(),
  description: z.string(),
  mimeType: z.string(),
  resourceType: z.string(),
  isEnabled: z.boolean(),
});
export type ResourceRow = z.infer<typeof resourceRowSchema>;

/** Exposed tool with joined capability — used by mcp-tools-list */
export const exposedToolRowSchema = z.object({
  id: z.string(),
  capabilityId: z.string(),
  isEnabled: z.boolean(),
  customName: z.string().nullable(),
  customDescription: z.string().nullable(),
  rateLimitPerKey: z.number().nullable(),
  requiresScope: z.string().nullable(),
  // 2025-06-18 MCP tool annotations (advisory hints to clients)
  customTitle: z.string().nullable(),
  readOnlyHint: z.boolean().nullable(),
  destructiveHint: z.boolean().nullable(),
  idempotentHint: z.boolean().nullable(),
  openWorldHint: z.boolean().nullable(),
  capability: z.object({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
    description: z.string(),
    category: z.string(),
  }),
});
export type ExposedToolRow = z.infer<typeof exposedToolRowSchema>;

/** Exposed prompt row — used by mcp-prompts-list */
export const promptRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  template: z.string(),
  argumentsSpec: z.array(mcpPromptArgumentSchema),
  isEnabled: z.boolean(),
  createdAt: z.string(),
});
export type PromptRow = z.infer<typeof promptRowSchema>;

/** API key row — used by mcp-keys-list */
export const apiKeyRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  keyPrefix: z.string(),
  scopes: z.array(z.string()),
  isActive: z.boolean(),
  expiresAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  rateLimitOverride: z.number().nullable(),
  createdAt: z.string(),
  creator: z.object({ name: z.string(), email: z.string() }),
  /** The version of its scopes: sent back as `If-Match` when they are saved. */
  version: z.string(),
});
export type ApiKeyRow = z.infer<typeof apiKeyRowSchema>;

/** Audit log entry — used by mcp-audit-log */
export const auditEntrySchema = z.object({
  id: z.string(),
  method: z.string(),
  toolSlug: z.string().nullable(),
  resourceUri: z.string().nullable(),
  responseCode: z.string(),
  errorMessage: z.string().nullable(),
  durationMs: z.number(),
  clientIp: z.string().nullable(),
  createdAt: z.string(),
  apiKey: z.object({ name: z.string(), keyPrefix: z.string() }).nullable(),
});
export type AuditEntry = z.infer<typeof auditEntrySchema>;

export const auditMetaSchema = z.object({
  page: z.number(),
  limit: z.number(),
  total: z.number(),
  totalPages: z.number(),
});
export type AuditMeta = z.infer<typeof auditMetaSchema>;

// ============================================================================
// Exported constants
// ============================================================================

export { ALL_MCP_SCOPES };
