/**
 * Admin MCP — API Key Rotation
 *
 * POST /api/v1/admin/orchestration/mcp/keys/:id/rotate
 *
 * Generates fresh key material for an existing MCP API key.
 * The new plaintext key is returned ONCE in the response body and
 * is never stored. The previous key is immediately invalidated
 * (keyHash is replaced atomically). The key's org is not touched: rotation
 * replaces the material, never where the key acts (§106).
 *
 * Body (optional): { expiresAt?: ISO date string | null }
 *
 * Auth: Admin role required.
 */

import { withAdminAuth } from '@/lib/auth/guards';
import { prisma } from '@/lib/db/client';
import { successResponse } from '@/lib/api/responses';
import { NotFoundError } from '@/lib/api/errors';
import { orgForMint } from '@/lib/tenancy/entry';
import { validateRequestBody } from '@/lib/api/validation';
import { getRouteLogger } from '@/lib/api/context';
import { getClientIP } from '@/lib/security/ip';
import { generateApiKey } from '@/lib/orchestration/mcp/auth';
import { mcpApiKeyRotateSchema } from '@/lib/validations/mcp';
import { cuidSchema } from '@/lib/validations/common';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import type { Prisma } from '@prisma/client';

const SAFE_SELECT = {
  id: true,
  name: true,
  keyPrefix: true,
  scopes: true,
  isActive: true,
  expiresAt: true,
  lastUsedAt: true,
  rateLimitOverride: true,
  orgId: true,
  createdAt: true,
  updatedAt: true,
} as const;

export const POST = withAdminAuth<{ id: string }>(
  async (request, session, { params }) => {
    const { id } = await params;
    cuidSchema.parse(id);

    const clientIP = getClientIP(request);

    const log = await getRouteLogger(request);

    const existing = await prisma.mcpApiKey.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('API key not found');
    // New key material is a new credential: refused inside a support session,
    // as minting one is (`orgForMint`, §121), since the key acts as whoever
    // rotates it and would outlive the grant.
    orgForMint();

    const body = await validateRequestBody(request, mcpApiKeyRotateSchema);
    const { plaintext, hash, prefix } = generateApiKey();

    const updateData: Prisma.McpApiKeyUpdateInput = {
      keyHash: hash,
      keyPrefix: prefix,
      // The admin who rotates now holds the only copy of the key, so it acts
      // as them from here (t-1132): every call runs as the key's creator, and
      // a key works only while its creator could mint it. Rotating a key whose
      // creator left or was demoted is how an admin brings it back.
      creator: { connect: { id: session.user.id } },
    };
    if (body.expiresAt !== undefined) {
      updateData.expiresAt = body.expiresAt;
    }

    const updated = await prisma.mcpApiKey.update({
      where: { id },
      data: updateData,
      select: SAFE_SELECT,
    });

    log.info('MCP API key rotated', {
      adminId: session.user.id,
      keyId: id,
      previousPrefix: existing.keyPrefix,
      newPrefix: prefix,
    });

    logAdminAction({
      userId: session.user.id,
      action: 'mcp_api_key.rotate',
      entityType: 'mcp_api_key',
      entityId: id,
      entityName: existing.name,
      metadata: { previousPrefix: existing.keyPrefix, newPrefix: prefix },
      clientIp: clientIP,
    });

    // plaintext is returned once only — never stored or logged
    return successResponse({
      ...updated,
      plaintextKey: plaintext,
    });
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
