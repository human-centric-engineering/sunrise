/**
 * Admin Orchestration — the embedding switch's cut-over (§132 t-1253)
 *
 * POST /api/v1/admin/orchestration/embeddings/switch/cutover —
 *      `{ acceptUnfinished: boolean }`: move search to the new model, org by
 *      org, then make it the install's model. Answers the `Run`, `done`.
 *      - 404 `SWITCH_NOT_FOUND`: no switch is running.
 *      - 409 `SWITCH_NOT_READY`: the switch is still re-embedding, or done.
 *      - 409 `CUTOVER_IN_PROGRESS`: a cut-over is moving the orgs now.
 *      - 422 `MODEL_NOT_ACTIVE`: the new model can no longer embed; nothing changes.
 *      - 422 `DOCUMENTS_UNFINISHED`: documents have not been re-embedded and
 *        `acceptUnfinished` is not true; nothing changes. `details` carries
 *        `unfinishedDocuments` and `failedDocuments`.
 *      A cut-over that stopped part way is resumed by asking again.
 *
 * Platform admins only, from the install org only: it changes the model every
 * org searches with (`writesSharedSettings`). Rate-limited centrally by
 * `proxy.ts`. See `.context/orchestration/embedding-switch.md`.
 */

import { withAdminAuth } from '@/lib/auth/guards';
import { successResponse } from '@/lib/api/responses';
import { validateRequestBody } from '@/lib/api/validation';
import { getRouteLogger } from '@/lib/api/context';
import { getClientIP } from '@/lib/security/ip';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { cutOverEmbeddingSwitch } from '@/lib/orchestration/knowledge/embedding-switch/cutover';
import { embeddingSwitchCutoverSchema } from '@/lib/validations/orchestration';

export const POST = withAdminAuth(
  async (request, session) => {
    const log = await getRouteLogger(request);
    const body = await validateRequestBody(request, embeddingSwitchCutoverSchema);
    const run = await cutOverEmbeddingSwitch({ acceptUnfinished: body.acceptUnfinished });

    logAdminAction({
      userId: session.user.id,
      action: 'embedding_switch.cutover',
      entityType: 'embedding_switch',
      entityId: run.id,
      entityName: `${run.fromModelId} → ${run.toModelId}`,
      metadata: {
        acceptUnfinished: body.acceptUnfinished,
        failedDocuments: run.failedDocuments,
        state: run.state,
      },
      clientIp: getClientIP(request),
    });
    log.info('Embedding switch cut over', { switchId: run.id, state: run.state });
    return successResponse(run);
  },
  { writesSharedSettings: true }
);
