/**
 * Admin Orchestration — estimate an embedding model switch (§132 t-1252)
 *
 * POST /api/v1/admin/orchestration/embeddings/switch/estimate —
 *      `{ modelId, provider? }` → `{ chunks, orgs, estimatedCostUsd, local }`:
 *      every org's chunks, priced at the model's list price. A local model is
 *      free; a model with no list price answers `estimatedCostUsd: null`.
 *      Refused (422) for a model a switch could not go to, with the same codes
 *      as a start.
 *
 * Platform admins only, from the install org only (it counts every org's
 * chunks). Writes nothing. Rate-limited centrally by `proxy.ts`.
 */

import { withAdminAuth } from '@/lib/auth/guards';
import { successResponse } from '@/lib/api/responses';
import { validateRequestBody } from '@/lib/api/validation';
import { assertSwitchReadFromInstallOrg } from '@/lib/orchestration/knowledge/embedding-switch/access';
import { estimateEmbeddingSwitch } from '@/lib/orchestration/knowledge/embedding-switch/estimate';
import { embeddingSwitchModelSchema } from '@/lib/validations/orchestration';

// Writes nothing, so it declares no write: held to the install org because it
// counts every org's chunks, by the rule asked in the handler.
export const POST = withAdminAuth(async (request, session) => {
  assertSwitchReadFromInstallOrg(session.principal);
  const body = await validateRequestBody(request, embeddingSwitchModelSchema);
  return successResponse(await estimateEmbeddingSwitch(body));
});
