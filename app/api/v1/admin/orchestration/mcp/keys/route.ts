/**
 * Admin MCP — API Keys
 *
 * GET  /api/v1/admin/orchestration/mcp/keys — list API keys
 * POST /api/v1/admin/orchestration/mcp/keys — create API key (returns plaintext once)
 */

import { withAdminAuth } from '@/lib/auth/guards';
import { prisma } from '@/lib/db/client';
import { successResponse, paginatedResponse } from '@/lib/api/responses';
import { validateRequestBody, validateQueryParams } from '@/lib/api/validation';
import { getRouteLogger } from '@/lib/api/context';
import { getClientIP } from '@/lib/security/ip';
import { generateApiKey } from '@/lib/orchestration/mcp';
import { mcpKeyUserStanding } from '@/lib/orchestration/mcp/auth';
import { ConflictError } from '@/lib/api/errors';
import { createApiKeyWithCustomScopesSchema, listApiKeysQuerySchema } from '@/lib/validations/mcp';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { orgForMint } from '@/lib/tenancy/entry';
import { assertKeyRateLimitAllowed } from '@/lib/orchestration/mcp/key-rate-limit';
import { assertKeyScopesAllowed, keyScopesVersion } from '@/lib/orchestration/mcp/key-scopes';

export const GET = withAdminAuth(
  async (request) => {
    const log = await getRouteLogger(request);
    const { page, limit, isActive } = validateQueryParams(
      new URL(request.url).searchParams,
      listApiKeysQuerySchema
    );

    const where: Record<string, unknown> = {};
    if (isActive !== undefined) where.isActive = isActive;

    const skip = (page - 1) * limit;

    const [items, total] = await Promise.all([
      prisma.mcpApiKey.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          name: true,
          keyPrefix: true,
          scopes: true,
          scope: true,
          isActive: true,
          expiresAt: true,
          lastUsedAt: true,
          rateLimitOverride: true,
          orgId: true,
          createdBy: true,
          createdAt: true,
          updatedAt: true,
          creator: { select: { name: true, email: true } },
        },
      }),
      prisma.mcpApiKey.count({ where }),
    ]);

    log.info('MCP API keys listed', { count: items.length, total });
    const rows = items.map((key) => ({ ...key, version: keyScopesVersion(key) }));
    return paginatedResponse(rows, { page, limit, total });
  },
  {
    tier: 'org',
    ownership: {
      decidedBy: 'nothing',
      because:
        'MCP keys are the org’s integration credentials, not anyone’s personal rows; row isolation bounds them to the entered org.',
    },
  }
);

export const POST = withAdminAuth(
  async (request, session) => {
    const clientIP = getClientIP(request);

    const log = await getRouteLogger(request);
    const body = await validateRequestBody(request, createApiKeyWithCustomScopesSchema);
    await assertKeyRateLimitAllowed(session.principal, body.rateLimitOverride);
    await assertKeyScopesAllowed(session.principal, body.scopes);

    // The org the request acts in (§106, t-673). The key is deleted with its
    // org (Cascade) and refused once its creator leaves the org or is erased
    // (#1358); `authenticateMcpRequest` enters this org for every request it
    // admits.
    const orgId = orgForMint();

    // Every request with the key asks whether its creator may still use it
    // (`mcpKeyUserStanding`). Ask it now too, so the console never hands out a
    // key that is refused on first use: with no app rule this is the admission
    // the guard just gave, but an app's `canUseMcpKey` can be narrower than
    // this route's `canAdminister` (#1403).
    if ((await mcpKeyUserStanding(session.user.id, orgId)) !== 'ok') {
      throw new ConflictError(
        'You could not use an MCP key in this organisation, so a key made here would not work. Ask someone who can to create it.'
      );
    }

    const { plaintext, hash, prefix } = generateApiKey();

    const key = await prisma.mcpApiKey.create({
      data: {
        name: body.name,
        keyHash: hash,
        keyPrefix: prefix,
        scopes: body.scopes,
        scope: body.scope ?? undefined,
        expiresAt: body.expiresAt ?? null,
        rateLimitOverride: body.rateLimitOverride ?? null,
        createdBy: session.user.id,
        orgId,
      },
    });

    log.info('MCP API key created', {
      adminId: session.user.id,
      keyId: key.id,
      keyPrefix: prefix,
      scopes: body.scopes,
    });

    logAdminAction({
      userId: session.user.id,
      action: 'mcp_api_key.create',
      entityType: 'mcp_api_key',
      entityId: key.id,
      entityName: key.name,
      metadata: { keyPrefix: prefix, scopes: body.scopes },
      clientIp: clientIP,
    });

    // Return plaintext once — it cannot be retrieved again
    return successResponse(
      {
        id: key.id,
        name: key.name,
        keyPrefix: key.keyPrefix,
        scopes: key.scopes,
        scope: key.scope,
        orgId: key.orgId,
        plaintext,
      },
      undefined,
      { status: 201 }
    );
  },
  {
    // A literal, so review sees what the route opens (the admin-tier roster
    // requires it). `MCP_KEY_MINT_ROUTE` in lib/orchestration/mcp/auth.ts asks
    // the same admission of a key's creator on every request (t-1132); a test
    // pins the two together, so change both.
    tier: 'org',
    ownership: {
      decidedBy: 'nothing',
      because:
        'MCP keys are the org’s integration credentials, not anyone’s personal rows; row isolation bounds them to the entered org.',
    },
  }
);
