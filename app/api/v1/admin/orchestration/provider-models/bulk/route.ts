/**
 * Admin Orchestration — Bulk add provider models to the matrix
 *
 * POST /api/v1/admin/orchestration/provider-models/bulk
 *
 * Used by the discovery dialog to commit a multi-pick selection in
 * one round trip. Each row in the request reuses the same field set
 * as the single-row POST minus `providerSlug` (driven from the
 * envelope) and `slug` (server-derived, matching the existing
 * `toSlug()` rule on the form).
 *
 * Insert strategy: `prisma.aiProviderModel.createMany` with
 * `skipDuplicates: true`. Postgres's `@@unique([providerSlug,
 * modelId])` and unique `slug` constraints filter conflicts
 * silently, so the response distinguishes `created` from `skipped`
 * by querying the matrix once before and after insertion. That
 * lets the dialog render "3 added, 2 skipped" honestly without
 * relying on the row count alone.
 *
 * Authentication: Admin role required.
 */

import { withAdminAuth } from '@/lib/auth/guards';
import { prisma } from '@/lib/db/client';
import { successResponse } from '@/lib/api/responses';
import { getRouteLogger } from '@/lib/api/context';
import { validateRequestBody } from '@/lib/api/validation';
import { invalidateModelCache } from '@/lib/orchestration/llm/provider-selector';
import { deriveMatrixSlug } from '@/lib/orchestration/llm/model-heuristics';
import { bulkCreateProviderModelsSchema } from '@/lib/validations/orchestration';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { getClientIP } from '@/lib/security/ip';

/**
 * Reason a row was skipped from the batch. `already_in_matrix` is
 * the common case — an active row already exists. `already_in_matrix_inactive`
 * means the row exists but was soft-deleted; the operator should
 * reactivate it from the matrix list rather than try to re-add via
 * discovery (the discovery LEFT JOIN intentionally hides inactive
 * rows so the operator can find them, but the unique constraint
 * still blocks insert).
 */
interface ConflictRow {
  modelId: string;
  reason: 'already_in_matrix' | 'already_in_matrix_inactive';
}

export const POST = withAdminAuth(
  async (request, session) => {
    const log = await getRouteLogger(request);
    const body = await validateRequestBody(request, bulkCreateProviderModelsSchema);

    // Pre-flight: which of these (providerSlug, modelId) pairs already
    // exist? Used to label conflicts in the response. createMany +
    // skipDuplicates would silently drop them, but the dialog needs
    // to surface "you tried to add X, but it's already in the matrix"
    // with the modelId — not just a count.
    //
    // Fetch active + inactive separately so the response can
    // distinguish "deactivated and needs reactivating" from
    // "actively curated already". The discovery dialog uses the
    // distinction to point operators at the matrix list for
    // reactivation instead of asking them to retry the same add.
    //
    // A row also blocks a model whose slug it holds: `deriveMatrixSlug`
    // folds `claude-haiku-5.5` and `claude-haiku-5-5` into one slug, and
    // the unique slug would drop the insert without naming the model.
    const requestedModelIds = body.models.map((m) => m.modelId);
    const slugOf = (modelId: string): string => deriveMatrixSlug(body.providerSlug, modelId);
    const existing = await prisma.aiProviderModel.findMany({
      where: {
        OR: [
          { providerSlug: body.providerSlug, modelId: { in: requestedModelIds } },
          { slug: { in: requestedModelIds.map(slugOf) } },
        ],
      },
      select: { modelId: true, slug: true, isActive: true, providerSlug: true },
    });
    const holderOf = (modelId: string): { isActive: boolean } | undefined =>
      existing.find(
        (r) =>
          (r.providerSlug === body.providerSlug && r.modelId === modelId) ||
          r.slug === slugOf(modelId)
      );

    // Two models in this request can fold into one slug too
    // (`x-1.5` and `x-1-5`). The first one is inserted; each later one
    // is reported as already in the matrix, held by that first row, so
    // `skipDuplicates` never drops a model the response doesn't name.
    const claimedSlugs = new Set<string>();
    const blockerOf = new Map<string, { isActive: boolean }>();
    for (const m of body.models) {
      const slug = slugOf(m.modelId);
      const blocker =
        holderOf(m.modelId) ?? (claimedSlugs.has(slug) ? { isActive: true } : undefined);
      if (blocker) blockerOf.set(m.modelId, blocker);
      else claimedSlugs.add(slug);
    }

    const rowsToInsert = body.models
      .filter((m) => !blockerOf.has(m.modelId))
      .map((m) => ({
        name: m.name,
        slug: slugOf(m.modelId),
        providerSlug: body.providerSlug,
        modelId: m.modelId,
        description: m.description,
        capabilities: m.capabilities,
        tierRole: m.tierRole,
        reasoningDepth: m.reasoningDepth,
        latency: m.latency,
        costEfficiency: m.costEfficiency,
        contextLength: m.contextLength,
        toolUse: m.toolUse,
        paramProfile: m.paramProfile ?? null,
        bestRole: m.bestRole,
        dimensions: m.dimensions ?? null,
        schemaCompatible: m.schemaCompatible ?? null,
        costPerMillionTokens: m.costPerMillionTokens ?? null,
        inputCostPerMillionTokens: m.inputCostPerMillionTokens ?? null,
        outputCostPerMillionTokens: m.outputCostPerMillionTokens ?? null,
        hasFreeTier: m.hasFreeTier ?? null,
        local: m.local,
        quality: m.quality ?? null,
        strengths: m.strengths ?? null,
        setup: m.setup ?? null,
        isDefault: false,
        isActive: true,
        createdBy: session.user.id,
      }));

    // skipDuplicates handles the rare race where two operators bulk-
    // add overlapping models concurrently — the second insert is
    // silently dropped instead of throwing P2002 mid-batch.
    const createResult = await prisma.aiProviderModel.createMany({
      data: rowsToInsert,
      skipDuplicates: true,
    });

    invalidateModelCache();

    const conflicts: ConflictRow[] = body.models.flatMap((m) => {
      const holder = blockerOf.get(m.modelId);
      if (!holder) return [];
      return [
        {
          modelId: m.modelId,
          reason: holder.isActive
            ? ('already_in_matrix' as const)
            : ('already_in_matrix_inactive' as const),
        },
      ];
    });

    // Use createResult.count as the source of truth — it covers the
    // race-condition path where another operator concurrently added
    // a row we hadn't pre-detected. The skipped count then captures
    // both pre-detected conflicts and any silent skip-duplicates.
    const skippedCount = body.models.length - createResult.count;

    log.info('Provider models bulk-created', {
      providerSlug: body.providerSlug,
      requested: body.models.length,
      created: createResult.count,
      skipped: skippedCount,
      adminId: session.user.id,
    });

    // §136 t-1064: every catalogue change is in the admin audit log. One row
    // for the batch: `createMany` returns a count, not the rows.
    if (createResult.count > 0) {
      logAdminAction({
        userId: session.user.id,
        action: 'provider_model.bulk_create',
        entityType: 'provider_model',
        entityName: `${createResult.count} ${body.providerSlug} model${createResult.count === 1 ? '' : 's'}`,
        metadata: {
          providerSlug: body.providerSlug,
          created: createResult.count,
          modelIds: rowsToInsert.map((r) => r.modelId),
        },
        clientIp: getClientIP(request),
      });
    }

    return successResponse(
      {
        created: createResult.count,
        skipped: skippedCount,
        conflicts,
      },
      undefined,
      { status: 201 }
    );
  },
  { writesSharedSettings: true }
);
