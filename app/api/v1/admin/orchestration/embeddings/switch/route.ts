/**
 * Admin Orchestration — the embedding model switch (§132 t-1252)
 *
 * GET  /api/v1/admin/orchestration/embeddings/switch — the model in use, the
 *      latest switch as a `Run` (every org's progress in one answer), and the
 *      models a switch could go to, each with whether it can and why not.
 * POST /api/v1/admin/orchestration/embeddings/switch — `{ modelId, provider? }`:
 *      start a switch. 201 with the `Run`; 409 while one is running; 422 for a
 *      model that is not an active embedding model, is the model in use, or
 *      has a width no search index serves.
 *
 * Platform admins only, from the install org only: the switch changes the
 * model every org searches with, and the `Run` names every org's progress. So
 * the GET is held to the install org too, by the same rule as a shared-settings
 * write (`writesSharedSettings`). The cut-over is `.../cutover` (t-1253).
 *
 * Rate-limited centrally by `proxy.ts`. See
 * `.context/orchestration/embedding-switch.md`.
 */

import { withAdminAuth } from '@/lib/auth/guards';
import { successResponse } from '@/lib/api/responses';
import { validateRequestBody } from '@/lib/api/validation';
import { getRouteLogger } from '@/lib/api/context';
import { getClientIP } from '@/lib/security/ip';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { assertSwitchReadFromInstallOrg } from '@/lib/orchestration/knowledge/embedding-switch/access';
import { getEmbeddingSwitchView } from '@/lib/orchestration/knowledge/embedding-switch/read';
import { startEmbeddingSwitch } from '@/lib/orchestration/knowledge/embedding-switch/start';
import { embeddingSwitchModelSchema } from '@/lib/validations/orchestration';

// Not a write, so it cannot declare one: the read names every org's
// progress, and is held to the install org by the same rule, asked here.
export const GET = withAdminAuth(async (_request, session) => {
  assertSwitchReadFromInstallOrg(session.principal);
  return successResponse(await getEmbeddingSwitchView());
});

export const POST = withAdminAuth(
  async (request, session) => {
    const log = await getRouteLogger(request);
    const body = await validateRequestBody(request, embeddingSwitchModelSchema);
    const run = await startEmbeddingSwitch(body, { userId: session.user.id });

    logAdminAction({
      userId: session.user.id,
      action: 'embedding_switch.start',
      entityType: 'embedding_switch',
      entityId: run.id,
      entityName: `${run.fromModelId} → ${run.toModelId}`,
      metadata: { fromModelId: run.fromModelId, toModelId: run.toModelId },
      clientIp: getClientIP(request),
    });
    log.info('Embedding switch started', { switchId: run.id, toModelId: run.toModelId });
    return successResponse(run, undefined, { status: 201 });
  },
  { writesSharedSettings: true }
);
