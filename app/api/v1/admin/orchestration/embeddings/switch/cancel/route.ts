/**
 * Admin Orchestration — cancel the embedding model switch (§132 t-1252)
 *
 * POST /api/v1/admin/orchestration/embeddings/switch/cancel → the `Run`, now
 *      `cancelled`, with every side vector removed. Search never read them, so
 *      it answers as before. 404 when no switch is running; 409 once the
 *      switch is switching or done (cancel exists only before the switch).
 *
 * Platform admins only, from the install org only. Rate-limited centrally by
 * `proxy.ts`.
 */

import { withAdminAuth } from '@/lib/auth/guards';
import { successResponse } from '@/lib/api/responses';
import { getRouteLogger } from '@/lib/api/context';
import { getClientIP } from '@/lib/security/ip';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { cancelEmbeddingSwitch } from '@/lib/orchestration/knowledge/embedding-switch/start';

export const POST = withAdminAuth(
  async (request, session) => {
    const log = await getRouteLogger(request);
    const run = await cancelEmbeddingSwitch();

    logAdminAction({
      userId: session.user.id,
      action: 'embedding_switch.cancel',
      entityType: 'embedding_switch',
      entityId: run.id,
      entityName: `${run.fromModelId} → ${run.toModelId}`,
      metadata: { chunksDone: run.chunksDone, costUsd: run.costUsd },
      clientIp: getClientIP(request),
    });
    log.info('Embedding switch cancelled', { switchId: run.id });
    return successResponse(run);
  },
  { writesSharedSettings: true }
);
