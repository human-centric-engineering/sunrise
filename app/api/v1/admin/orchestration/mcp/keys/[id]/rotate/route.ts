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
import { ConflictError, ForbiddenError, NotFoundError } from '@/lib/api/errors';
import { orgOfColumn } from '@/lib/tenancy/entry';
import { getTenantContext } from '@/lib/tenancy/context';
import { isSupportEntry } from '@/lib/auth/support-principal';
import { validateRequestBody } from '@/lib/api/validation';
import {
  assertKeyLifeAllowed,
  keyLifeUnchanged,
  staleIfMissed,
} from '@/lib/orchestration/mcp/key-scopes';
import { getRouteLogger } from '@/lib/api/context';
import { getClientIP } from '@/lib/security/ip';
import { generateApiKey, mcpKeyUserStanding } from '@/lib/orchestration/mcp/auth';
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

    // New key material is a new credential: refused inside a support session,
    // as minting one is (§121), and before the lookup so the refusal says
    // nothing about which ids exist.
    if (isSupportEntry(getTenantContext())) {
      throw new ForbiddenError('Credentials cannot be created during a support session');
    }

    const existing = await prisma.mcpApiKey.findUnique({ where: { id } });
    if (!existing) throw new NotFoundError('API key not found');

    // Who the key acts as after this (t-1132). Every MCP call runs as its
    // creator, so rotating for fresh key material keeps them: the integration
    // stays who it was, with the data it owns. Only a key its creator can no
    // longer use (removed, demoted, erased) passes to the admin rotating it,
    // which is how a refused key is brought back. Both are judged in the KEY's
    // org, so a rotator who could not use it there is refused rather than
    // handed a key that fails on first use.
    const keyOrgId = orgOfColumn(existing.orgId);
    const creatorUsable =
      existing.createdBy !== null &&
      keyOrgId !== null &&
      (await mcpKeyUserStanding(existing.createdBy, keyOrgId)) === 'ok';
    if (!creatorUsable) {
      const rotatorUsable =
        keyOrgId !== null && (await mcpKeyUserStanding(session.user.id, keyOrgId)) === 'ok';
      if (!rotatorUsable) {
        throw new ConflictError(
          'This key’s creator can no longer use it, and neither could you in its organisation, so rotating it would not make it work. Revoke it, and create a new key from inside that organisation.'
        );
      }
    }
    const createdBy = creatorUsable ? existing.createdBy : session.user.id;

    const body = await validateRequestBody(request, mcpApiKeyRotateSchema);
    await assertKeyLifeAllowed(session.principal, existing, {
      ...body,
      handedOver: !creatorUsable,
    });
    const { plaintext, hash, prefix } = generateApiKey();

    const updateData: Prisma.McpApiKeyUpdateInput = {
      keyHash: hash,
      keyPrefix: prefix,
      ...(createdBy !== existing.createdBy && createdBy
        ? { creator: { connect: { id: createdBy } } }
        : {}),
    };
    if (body.expiresAt !== undefined) {
      updateData.expiresAt = body.expiresAt;
    }

    // Saved only while the key is still the one just judged, when it was.
    const judged = body.expiresAt !== undefined || !creatorUsable;
    const updated = await prisma.mcpApiKey
      .update({
        where: { id, ...(judged ? keyLifeUnchanged(existing) : {}) },
        data: updateData,
        select: SAFE_SELECT,
      })
      .catch((err: unknown) => {
        if (judged) staleIfMissed(err);
        throw err;
      });

    log.info('MCP API key rotated', {
      adminId: session.user.id,
      keyId: id,
      previousPrefix: existing.keyPrefix,
      newPrefix: prefix,
      reattributed: createdBy !== existing.createdBy,
    });

    logAdminAction({
      userId: session.user.id,
      action: 'mcp_api_key.rotate',
      entityType: 'mcp_api_key',
      entityId: id,
      entityName: existing.name,
      // Who the key acted as before and after, since the row keeps only the
      // latter.
      metadata: {
        previousPrefix: existing.keyPrefix,
        newPrefix: prefix,
        previousCreatedBy: existing.createdBy,
        createdBy,
      },
      clientIp: clientIP,
    });

    // plaintext is returned once only — never stored or logged
    return successResponse({
      ...updated,
      // Who every call with the new key acts as (t-1132).
      createdBy,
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
