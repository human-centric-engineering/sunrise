/**
 * Admin MCP — Exposed Tool by ID
 *
 * PATCH  /api/v1/admin/orchestration/mcp/tools/:id — update exposed tool
 * DELETE /api/v1/admin/orchestration/mcp/tools/:id — remove exposed tool
 */

import { withAdminAuth } from '@/lib/auth/guards';
import { prisma } from '@/lib/db/client';
import { successResponse } from '@/lib/api/responses';
import { NotFoundError } from '@/lib/api/errors';
import { validateRequestBody } from '@/lib/api/validation';
import { getRouteLogger } from '@/lib/api/context';
import { clearMcpToolCache } from '@/lib/orchestration/mcp';
import { updateExposedToolSchema } from '@/lib/validations/mcp';
import { cuidSchema } from '@/lib/validations/common';
import { getClientIP } from '@/lib/security/ip';
import { computeChanges, logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';

export const PATCH = withAdminAuth<{ id: string }>(
  async (request, session, { params }) => {
    const { id } = await params;
    cuidSchema.parse(id);

    const log = await getRouteLogger(request);
    const body = await validateRequestBody(request, updateExposedToolSchema);

    const existing = await prisma.mcpExposedTool.findUnique({
      where: { id },
      include: { capability: true },
    });
    if (!existing) throw new NotFoundError('Exposed tool not found');

    const updated = await prisma.mcpExposedTool.update({
      where: { id },
      data: body,
      include: { capability: true },
    });

    clearMcpToolCache();

    log.info('MCP exposed tool updated', {
      adminId: session.user.id,
      toolId: id,
      changedKeys: Object.keys(body),
    });

    logAdminAction({
      userId: session.user.id,
      action: 'mcp_exposed_tool.update',
      entityType: 'mcp_exposed_tool',
      entityId: id,
      entityName: updated.capability.slug,
      changes: computeChanges(existing, updated, { ignoreKeys: ['capability'] }),
      clientIp: getClientIP(request),
    });

    return successResponse(updated);
  },
  { writesSharedSettings: true }
);

export const DELETE = withAdminAuth<{ id: string }>(
  async (request, session, { params }) => {
    const { id } = await params;
    cuidSchema.parse(id);

    const log = await getRouteLogger(request);

    const existing = await prisma.mcpExposedTool.findUnique({
      where: { id },
      include: { capability: true },
    });
    if (!existing) throw new NotFoundError('Exposed tool not found');

    await prisma.mcpExposedTool.delete({ where: { id } });
    clearMcpToolCache();

    log.info('MCP exposed tool deleted', {
      adminId: session.user.id,
      toolId: id,
    });

    logAdminAction({
      userId: session.user.id,
      action: 'mcp_exposed_tool.delete',
      entityType: 'mcp_exposed_tool',
      entityId: id,
      entityName: existing.capability.slug,
      clientIp: getClientIP(request),
    });

    return successResponse({ id, deleted: true });
  },
  { writesSharedSettings: true }
);
