/**
 * Admin Orchestration — Settings singleton
 *
 * GET   /api/v1/admin/orchestration/settings — read the singleton row (upsert-on-read
 *       with computed defaults from the model registry). Lazy seed: no seeder touches
 *       this row, so admin edits survive re-seeds.
 * PATCH /api/v1/admin/orchestration/settings — partial update of `defaultModels`,
 *       `globalMonthlyBudgetUsd`, or `searchConfig`. Validates every model id
 *       against the registry and invalidates the in-memory cache so the next chat
 *       turn picks up the change. A change of the embedding model in use
 *       (`activeEmbeddingModelId`, or `defaultModels.embeddings` while nothing is
 *       picked) while any vector is stored is refused (409
 *       `EMBEDDING_SWITCH_REQUIRED`), pointing at the embedding switch (§132 t-1252).
 *       `defaultModels.embeddings` set to another model than the one picked is
 *       refused too (409 `EMBEDDING_MODEL_PICKED`): it would change nothing (t-1282).
 *
 * Authentication: Admin role required. Both GET and PATCH are rate-limited
 * centrally by `proxy.ts` via the orchestration tier in the policy table at
 * `lib/security/rate-limit-policy.ts`. GET performs an upsert-on-read, so it
 * is a mutating endpoint despite the HTTP verb — the cap still applies.
 */

import { Prisma } from '@prisma/client';
import { withAdminAuth } from '@/lib/auth/guards';
import { prisma } from '@/lib/db/client';
import { successResponse, errorResponse } from '@/lib/api/responses';
import { confidentialModelProblem } from '@/lib/orchestration/llm/confidential-route';
import { validateRequestBody } from '@/lib/api/validation';
import { getRouteLogger } from '@/lib/api/context';
import { getClientIP } from '@/lib/security/ip';
import { computeETag, checkConditional } from '@/lib/api/etag';
import { getModel } from '@/lib/orchestration/llm/model-registry';
import { hydrateFromDb as hydrateModelRegistryFromDb } from '@/lib/orchestration/llm/model-registry-db-hydrate';
import { invalidateSettingsCache } from '@/lib/orchestration/llm/settings-resolver';
import { invalidateOrchestrationSettingsCache } from '@/lib/orchestration/settings';
import { getEmbeddingModels } from '@/lib/orchestration/llm/embedding-models';
import { forgetMessageEmbeddingFailures } from '@/lib/orchestration/chat/message-embedder';
import {
  clearMessageVectorsAhead,
  planDirectEmbeddingChange,
  removeOtherModelsMessageVectors,
} from '@/lib/orchestration/knowledge/embedding-switch/direct-change';
import {
  embeddingsDefaultHasNoEffect,
  refusedEmbeddingModelChange,
} from '@/lib/orchestration/knowledge/embedding-switch/settings-guard';
import { runAsSystem } from '@/lib/tenancy/context';
import { parseAudioDefault } from '@/lib/orchestration/llm/audio-default';
import { parseModelPin } from '@/lib/orchestration/llm/model-pin';
import {
  costLogsOutliveExecutions,
  updateOrchestrationSettingsSchema,
} from '@/lib/validations/orchestration';
import { WRITER_TRANSACTION_OPTIONS } from '@/lib/privacy/erased-subjects';
import { requireIfMatch } from '@/lib/api/record-version';
import { isSealedSecretKeyConfigured } from '@/lib/security/sealed-secrets';
import { countOrgsWithProviderKeys } from '@/lib/orchestration/llm/org-provider-keys';
import { assertUnchangedSince, escalationVersion } from '@/lib/orchestration/config-versions';
import { logAdminAction, computeChanges } from '@/lib/orchestration/audit/admin-audit-logger';
import {
  getOrchestrationSettings,
  hydrateSettings,
  parseEscalationConfig,
  parseStoredDefaults,
} from '@/lib/orchestration/settings';

export const GET = withAdminAuth(async (request) => {
  const log = await getRouteLogger(request);
  // The escalation list, and its version for a save of it to send as If-Match
  // (§122 t-899), both from one read of the row rather than from the 30 s
  // cache `getOrchestrationSettings` serves the rest from: the cache is per process, so on another instance it can still hold
  // a list an erasure has since scrubbed, and a stale list beside a current
  // version would pass the save's check and write the person back.
  const [settings, stored, orgsWithProviderKeys] = await Promise.all([
    getOrchestrationSettings(),
    prisma.aiOrchestrationSettings.findUnique({
      where: { slug: 'global' },
      select: { escalationConfig: true },
    }),
    // What turning organisations' own keys off would refuse (§137 t-1044).
    // Only a warning line reads it, so a failed count shows as unknown rather
    // than failing the whole page.
    countOrgsWithProviderKeys().catch((err: unknown) => {
      log.warn('Could not count the orgs holding their own AI keys', {
        errorName: err instanceof Error ? err.name : typeof err,
      });
      return null;
    }),
  ]);
  const body = {
    ...settings,
    escalationConfig: parseEscalationConfig(stored?.escalationConfig),
    escalationVersion: escalationVersion(stored?.escalationConfig),
    orgsWithProviderKeys,
    // Whether the switch can be turned on. Presence only, as Config Health reports it.
    sealedSecretKeyConfigured: isSealedSecretKeyConfigured(),
  };

  const etag = computeETag(body);
  const notModified = checkConditional(request, etag);
  if (notModified) return notModified;

  log.info('Orchestration settings fetched', {
    hasGlobalCap: settings.globalMonthlyBudgetUsd !== null,
  });
  return successResponse(body, undefined, { headers: { ETag: etag } });
});

export const PATCH = withAdminAuth(
  async (request, session) => {
    const clientIP = getClientIP(request);

    const log = await getRouteLogger(request);

    // Hydrate the in-memory model registry from the DB-managed
    // `AiProviderModel` matrix BEFORE validating the body. The schema's
    // `defaultModels` refinement runs `validateTaskDefaults()` →
    // synchronous `getModel()`, which otherwise only sees the static +
    // OpenRouter-cached models. Operator-added rows (e.g. a date-stamped
    // `gpt-5.5-pro-2026-04-23` surfaced via model discovery) live only in
    // the DB, so without this hydration a model that the settings form
    // offers in its dropdown is rejected on save with `VALIDATION_ERROR`
    // (issue #302). Soft-fails internally, so a DB hiccup just leaves a
    // genuinely-unknown id to be rejected as before. Mirrors the other
    // model-id paths (workflow execute, cost estimation) that already
    // hydrate first.
    await hydrateModelRegistryFromDb();

    const body = await validateRequestBody(request, updateOrchestrationSettingsSchema);
    // A save of the escalation list says which version it loaded (§122
    // t-899); a save of anything else on the row does not need to.
    const loadedAt = body.escalationConfig !== undefined ? requireIfMatch(request) : undefined;

    // The model for confidential messages (§130 t-1038): refused unless it
    // could answer a confidential turn, so it is never saved broken.
    if (body.confidentialModel) {
      const problem = await confidentialModelProblem(body.confidentialModel);
      if (problem) {
        return errorResponse(
          `That model can't be the model for confidential messages. ${problem}`,
          {
            code: 'VALIDATION_ERROR',
            status: 400,
            details: { field: 'confidentialModel' },
          }
        );
      }
    }

    // Validate the active-embedding-model FK against the model matrix. The
    // Zod schema only enforces "non-empty string", since the foreign key
    // is a cuid we can't refine sync. The runtime needs an active embedding-
    // capable row with a non-null `dimensions` (the embedder enforces these
    // same gates in `resolveActiveEmbeddingConfig`), so reject early if any
    // gate fails — otherwise the failure only surfaces on the next chat
    // turn / search call.
    if (body.activeEmbeddingModelId !== undefined && body.activeEmbeddingModelId !== null) {
      const model = await prisma.aiProviderModel.findUnique({
        where: { id: body.activeEmbeddingModelId },
        select: { isActive: true, capabilities: true, dimensions: true },
      });
      if (
        !model ||
        !model.isActive ||
        !model.capabilities.includes('embedding') ||
        !model.dimensions ||
        model.dimensions <= 0
      ) {
        return errorResponse(
          'activeEmbeddingModelId must reference an active AiProviderModel with capability:"embedding" and a non-null `dimensions`',
          {
            code: 'VALIDATION_ERROR',
            status: 400,
            details: { field: 'activeEmbeddingModelId', value: body.activeEmbeddingModelId },
          }
        );
      }
    }

    // Defence-in-depth: validate the embeddings slot against the DB-backed
    // embedding-model registry. The Zod schema only enforces a non-empty
    // string here (the chat-only `getModel()` lookup that backs the other
    // task slots can't see embedding ids, and Zod refinements are sync), so
    // without this check an admin could PATCH any string into the slot and
    // the failure would only surface at the next chat turn that needs an
    // embedding. The form's dropdown sends the bare model id (e.g.
    // `text-embedding-3-small`), so we match against `EmbeddingModelInfo.model`.
    if (body.defaultModels?.embeddings) {
      const known = await getEmbeddingModels();
      const isKnown = known.some((m) => m.model === body.defaultModels!.embeddings);
      if (!isKnown) {
        return errorResponse('Unknown embedding model id', {
          code: 'VALIDATION_ERROR',
          status: 400,
          details: {
            task: 'embeddings',
            value: body.defaultModels.embeddings,
          },
        });
      }
    }

    // After the embeddings slot is validated, so a misspelt id is a 400.
    // A change of the embedding model in use while vectors are stored goes
    // through the switch (§132 t-1252): changed here, every stored vector
    // would drop out of search until re-embedded. With none stored it changes
    // as before; see `refusedEmbeddingModelChange` for what counts as a change.
    const embeddingFields = {
      activeEmbeddingModelId: body.activeEmbeddingModelId,
      defaultEmbeddingsModel: body.defaultModels?.embeddings,
    };
    const refusedField = await refusedEmbeddingModelChange(embeddingFields);
    if (refusedField) {
      return errorResponse(
        'The embedding model cannot be changed here while vectors are stored: they would drop ' +
          'out of search until re-embedded. Start a switch instead (POST ' +
          '/api/v1/admin/orchestration/embeddings/switch), which re-embeds everything beside ' +
          'the old vectors before search changes over.',
        {
          code: 'EMBEDDING_SWITCH_REQUIRED',
          status: 409,
          details: {
            field: refusedField,
            switchEndpoint: '/api/v1/admin/orchestration/embeddings/switch',
          },
        }
      );
    }

    // The embeddings default decides nothing while a model is picked, so a
    // save of another one would answer 200 and change nothing (t-1282).
    if (await embeddingsDefaultHasNoEffect(embeddingFields)) {
      return errorResponse(
        'This default would change nothing: an embedding model is picked, and search and ' +
          'uploads use that one. Change it on the Embedding model card, under Orchestration → ' +
          'Settings.',
        {
          code: 'EMBEDDING_MODEL_PICKED',
          status: 409,
          details: { field: 'defaultModels.embeddings' },
        }
      );
    }

    // A chat, routing or reasoning default that names its provider (§136
    // t-1068) must name a model that provider offers. The schema's check
    // asks the registry, which holds one entry per model id and so cannot
    // say whether Azure offers `gpt-4o` while OpenAI's entry holds the id;
    // the catalogue can. A bare id is left to that check, as before.
    for (const task of ['routing', 'chat', 'reasoning'] as const) {
      const pin = parseModelPin(body.defaultModels?.[task]);
      if (pin === null || pin.providerSlug === null) continue;
      const [row, providerRow] = await Promise.all([
        prisma.aiProviderModel.findFirst({
          where: { providerSlug: pin.providerSlug, modelId: pin.modelId, isActive: true },
          select: { id: true },
        }),
        prisma.aiProviderConfig.findFirst({
          where: { slug: pin.providerSlug, isActive: true },
          select: { id: true },
        }),
      ]);
      // A provider that is not set up cannot serve it, whatever it offers.
      if (!providerRow) {
        return errorResponse(`Unknown provider — "${pin.providerSlug}" is not an active provider`, {
          code: 'VALIDATION_ERROR',
          status: 400,
          details: { task, value: body.defaultModels?.[task] },
        });
      }
      if (!row && getModel(pin.modelId)?.provider !== pin.providerSlug) {
        return errorResponse(
          `Unknown model — provider "${pin.providerSlug}" has no active model "${pin.modelId}" in the model matrix`,
          {
            code: 'VALIDATION_ERROR',
            status: 400,
            details: { task, value: body.defaultModels?.[task] },
          }
        );
      }
    }

    // Audio is matrix-driven: the slot must point at an active
    // AiProviderModel row whose capabilities include 'audio'. The
    // hardcoded model-registry can't validate this (audio support is
    // declared per row, not in the registry), and Zod refinements are
    // sync, so the check runs here. Without it an admin could PATCH any
    // string and the failure would only surface when a voice request
    // hits the runtime and getAudioProvider() returns null.
    //
    // Stored values are `${providerSlug}::${modelId}` composites — see
    // `lib/orchestration/llm/audio-default.ts` for why. Legacy bare-
    // model-id values are accepted defensively (parser returns
    // providerSlug=null) so a row written before the composite landed
    // still validates against any matching audio matrix entry; the
    // next operator save rewrites with the composite.
    if (body.defaultModels?.audio) {
      const parsed = parseAudioDefault(body.defaultModels.audio);
      if (!parsed) {
        return errorResponse(
          'Audio default must be a non-empty `${providerSlug}::${modelId}` string',
          {
            code: 'VALIDATION_ERROR',
            status: 400,
            details: { task: 'audio', value: body.defaultModels.audio },
          }
        );
      }
      const where: Prisma.AiProviderModelWhereInput = {
        modelId: parsed.modelId,
        isActive: true,
        capabilities: { has: 'audio' },
      };
      if (parsed.providerSlug) {
        where.providerSlug = parsed.providerSlug;
      }
      const match = await prisma.aiProviderModel.findFirst({ where, select: { id: true } });
      if (!match) {
        return errorResponse(
          'Unknown audio model — add a row to the model matrix with capability:"audio" for this provider first',
          {
            code: 'VALIDATION_ERROR',
            status: 400,
            details: { task: 'audio', value: body.defaultModels.audio },
          }
        );
      }
    }

    // Merge patch into existing row. `defaultModels` keeps what is stored and
    // takes what was sent, nothing else (t-1283): the registry's suggestions
    // are for display, and one stored beside a save would read from then on as
    // an administrator's choice.
    const existing = await prisma.aiOrchestrationSettings.findUnique({ where: { slug: 'global' } });

    // Organisations' own AI keys (§137 t-1044) are held sealed, so they can be
    // switched ON only while there is a master key to seal them with. Only a
    // change from off is refused: a client resending the `true` it read must
    // still be able to save everything else after the master key has gone.
    // Turning them off is always allowed: it refuses the orgs that hold keys
    // rather than moving them to the install's key.
    if (
      body.orgProviderKeysEnabled === true &&
      existing?.orgProviderKeysEnabled !== true &&
      !isSealedSecretKeyConfigured()
    ) {
      return errorResponse(
        "Organisations' own AI keys can't be turned on: no master key for sealing them is configured. Set SEALED_SECRET_KEYS and SEALED_SECRET_ACTIVE_KEY, then try again.",
        {
          code: 'VALIDATION_ERROR',
          status: 400,
          details: { field: 'orgProviderKeysEnabled' },
        }
      );
    }

    // Retention coupling: cost logs must outlive the executions that reference
    // them, or the cost breakdown empties out under executions still on file
    // (see the refine on `updateOrchestrationSettingsSchema`). The schema catches
    // a whole-form save; this catches a patch that moves one side only, which is
    // what the API surface allows and the UI does not do.
    //
    // Only a body that names one of the two is checked, as on the org route
    // (`incoherentRetentionPair`): a row persisted before #839 tightened the
    // rule (finite cost logs, executions kept for ever) must not 400 a PATCH
    // that changes something unrelated, such as the budget.
    const touchesRetentionPair =
      body.costLogRetentionDays !== undefined || body.executionRetentionDays !== undefined;
    const effectiveCostLogDays =
      body.costLogRetentionDays !== undefined
        ? body.costLogRetentionDays
        : (existing?.costLogRetentionDays ?? null);
    const effectiveExecutionDays =
      body.executionRetentionDays !== undefined
        ? body.executionRetentionDays
        : (existing?.executionRetentionDays ?? null);
    if (
      touchesRetentionPair &&
      !costLogsOutliveExecutions(effectiveCostLogDays, effectiveExecutionDays)
    ) {
      const keeping =
        effectiveExecutionDays === null
          ? 'executions you are keeping for ever'
          : `executions you are keeping for ${effectiveExecutionDays} days`;
      return errorResponse(
        `Cost log retention (${effectiveCostLogDays} days) is shorter than execution retention, so the cost breakdown empties out for ${keeping}. Lengthen costLogRetentionDays, or set it to null to keep cost logs for ever.`,
        {
          code: 'VALIDATION_ERROR',
          status: 400,
          details: {
            costLogRetentionDays: effectiveCostLogDays,
            executionRetentionDays: effectiveExecutionDays,
          },
        }
      );
    }

    const mergedDefaults: Record<string, string> = {
      ...parseStoredDefaults(existing?.defaultModels),
      ...body.defaultModels,
    };

    const updateData: Prisma.AiOrchestrationSettingsUpdateInput = {};
    if (body.defaultModels) {
      updateData.defaultModels = mergedDefaults;
    }
    if (body.globalMonthlyBudgetUsd !== undefined) {
      updateData.globalMonthlyBudgetUsd = body.globalMonthlyBudgetUsd;
    }
    if (body.searchConfig !== undefined) {
      updateData.searchConfig = body.searchConfig === null ? Prisma.JsonNull : body.searchConfig;
    }
    if (body.defaultApprovalTimeoutMs !== undefined) {
      updateData.defaultApprovalTimeoutMs = body.defaultApprovalTimeoutMs;
    }
    if (body.approvalDefaultAction !== undefined) {
      updateData.approvalDefaultAction = body.approvalDefaultAction;
    }
    if (body.voiceInputGloballyEnabled !== undefined) {
      updateData.voiceInputGloballyEnabled = body.voiceInputGloballyEnabled;
    }
    if (body.imageInputGloballyEnabled !== undefined) {
      updateData.imageInputGloballyEnabled = body.imageInputGloballyEnabled;
    }
    if (body.documentInputGloballyEnabled !== undefined) {
      updateData.documentInputGloballyEnabled = body.documentInputGloballyEnabled;
    }
    if (body.inputGuardMode !== undefined) {
      updateData.inputGuardMode = body.inputGuardMode;
    }
    if (body.outputGuardMode !== undefined) {
      updateData.outputGuardMode = body.outputGuardMode;
    }
    if (body.citationGuardMode !== undefined) {
      updateData.citationGuardMode = body.citationGuardMode;
    }
    if (body.webhookRetentionDays !== undefined) {
      updateData.webhookRetentionDays = body.webhookRetentionDays;
    }
    if (body.webhookDlqRetentionDays !== undefined) {
      updateData.webhookDlqRetentionDays = body.webhookDlqRetentionDays;
    }
    if (body.costLogRetentionDays !== undefined) {
      updateData.costLogRetentionDays = body.costLogRetentionDays;
    }
    if (body.auditLogRetentionDays !== undefined) {
      updateData.auditLogRetentionDays = body.auditLogRetentionDays;
    }
    if (body.executionRetentionDays !== undefined) {
      updateData.executionRetentionDays = body.executionRetentionDays;
    }
    if (body.evaluationRetentionDays !== undefined) {
      updateData.evaluationRetentionDays = body.evaluationRetentionDays;
    }
    if (body.maxConversationsPerUser !== undefined) {
      updateData.maxConversationsPerUser = body.maxConversationsPerUser;
    }
    if (body.maxMessagesPerConversation !== undefined) {
      updateData.maxMessagesPerConversation = body.maxMessagesPerConversation;
    }
    if (body.stuckExecutionThresholdMins !== undefined) {
      updateData.stuckExecutionThresholdMins = body.stuckExecutionThresholdMins;
    }
    if (body.defaultMaxCostPerExecutionUsd !== undefined) {
      updateData.defaultMaxCostPerExecutionUsd = body.defaultMaxCostPerExecutionUsd;
    }
    if (body.defaultMaxCostPerTurnUsd !== undefined) {
      updateData.defaultMaxCostPerTurnUsd = body.defaultMaxCostPerTurnUsd;
    }
    if (body.privacyMode !== undefined) {
      updateData.privacyMode = body.privacyMode;
    }
    if (body.privacyIgnoredEntityTypes !== undefined) {
      updateData.privacyIgnoredEntityTypes = body.privacyIgnoredEntityTypes;
    }
    if (body.privacyProtectLocalProviders !== undefined) {
      updateData.privacyProtectLocalProviders = body.privacyProtectLocalProviders;
    }
    if (body.privacyEmbeddingsPolicy !== undefined) {
      updateData.privacyEmbeddingsPolicy = body.privacyEmbeddingsPolicy;
    }
    if (body.privacyConfidentialPersonal !== undefined) {
      updateData.privacyConfidentialPersonal = body.privacyConfidentialPersonal;
    }
    if (body.privacyConfidentialCommercial !== undefined) {
      updateData.privacyConfidentialCommercial = body.privacyConfidentialCommercial;
    }
    if (body.confidentialModel !== undefined) {
      updateData.confidentialModelProvider = body.confidentialModel?.providerSlug ?? null;
      updateData.confidentialModel = body.confidentialModel?.model ?? null;
    }
    if (body.orgProviderKeysEnabled !== undefined) {
      updateData.orgProviderKeysEnabled = body.orgProviderKeysEnabled;
    }
    if (body.escalationConfig !== undefined) {
      updateData.escalationConfig =
        body.escalationConfig === null ? Prisma.JsonNull : body.escalationConfig;
    }
    if (body.embedAllowedOrigins !== undefined) {
      // Schema's `.transform` already normalised each entry to its
      // canonical `.origin` form — write straight through.
      updateData.embedAllowedOrigins = body.embedAllowedOrigins;
    }
    if (body.activeEmbeddingModelId !== undefined) {
      updateData.activeEmbeddingModel = body.activeEmbeddingModelId
        ? { connect: { id: body.activeEmbeddingModelId } }
        : { disconnect: true };
    }

    // A new pick takes the message vectors of other models out with the save,
    // so the backfill re-embeds those messages (t-1256). Planned first: a
    // model that cannot be used is refused before anything changes.
    const embeddingChange = await planDirectEmbeddingChange(body.activeEmbeddingModelId);
    if (embeddingChange) {
      // Asked again in the save; asked here so a stale form clears nothing.
      if (loadedAt) {
        await prisma.$transaction(
          (tx) => assertUnchangedSince(tx, { kind: 'escalation-list' }, loadedAt),
          WRITER_TRANSACTION_OPTIONS
        );
      }
      await clearMessageVectorsAhead(embeddingChange);
    }

    // The form saves its whole escalation list, so one opened before a person
    // was erased would write their address back. Refused when the list has
    // moved on since it was loaded (§122 t-899), under the lock erasure takes;
    // a list typed into a freshly loaded form is saved, erased or not.
    const save = () =>
      prisma.$transaction(async (tx) => {
        if (loadedAt) await assertUnchangedSince(tx, { kind: 'escalation-list' }, loadedAt);
        const saved = await tx.aiOrchestrationSettings.upsert({
          where: { slug: 'global' },
          create: {
            slug: 'global',
            defaultModels: mergedDefaults,
            globalMonthlyBudgetUsd: body.globalMonthlyBudgetUsd ?? null,
            searchConfig: body.searchConfig
              ? (body.searchConfig as unknown as Prisma.InputJsonValue)
              : Prisma.JsonNull,
            // A first save of the list writes it, so the version this answers
            // with is the list's, not an empty row's (t-899).
            ...(updateData.escalationConfig !== undefined
              ? { escalationConfig: updateData.escalationConfig }
              : {}),
            // So is a first save of the privacy settings: left out, the row
            // would take the column default (`detect`) whatever was chosen.
            ...(body.privacyMode !== undefined ? { privacyMode: body.privacyMode } : {}),
            ...(body.privacyIgnoredEntityTypes !== undefined
              ? { privacyIgnoredEntityTypes: body.privacyIgnoredEntityTypes }
              : {}),
            ...(body.privacyProtectLocalProviders !== undefined
              ? { privacyProtectLocalProviders: body.privacyProtectLocalProviders }
              : {}),
            ...(body.privacyEmbeddingsPolicy !== undefined
              ? { privacyEmbeddingsPolicy: body.privacyEmbeddingsPolicy }
              : {}),
            ...(body.privacyConfidentialPersonal !== undefined
              ? { privacyConfidentialPersonal: body.privacyConfidentialPersonal }
              : {}),
            ...(body.privacyConfidentialCommercial !== undefined
              ? { privacyConfidentialCommercial: body.privacyConfidentialCommercial }
              : {}),
            ...(body.confidentialModel
              ? {
                  confidentialModelProvider: body.confidentialModel.providerSlug,
                  confidentialModel: body.confidentialModel.model,
                }
              : {}),
            ...(body.orgProviderKeysEnabled !== undefined
              ? { orgProviderKeysEnabled: body.orgProviderKeysEnabled }
              : {}),
            // Or the vectors would go for a pick that was not saved (t-1256).
            ...(body.activeEmbeddingModelId
              ? { activeEmbeddingModel: { connect: { id: body.activeEmbeddingModelId } } }
              : {}),
          },
          update: updateData,
        });
        if (embeddingChange) await removeOtherModelsMessageVectors(tx, embeddingChange);
        return saved;
      }, WRITER_TRANSACTION_OPTIONS);
    const row = embeddingChange
      ? await runAsSystem('embedding model picked: remove every org’s message vectors', save)
      : await save();
    if (embeddingChange) await forgetMessageEmbeddingFailures();

    invalidateSettingsCache();
    // The singleton itself is cached for 30s now (#442) — clear it here so a save
    // is visible on the next read instead of up to 30s later.
    invalidateOrchestrationSettingsCache();

    logAdminAction({
      userId: session.user.id,
      action: 'settings.update',
      entityType: 'settings',
      entityId: 'global',
      changes: computeChanges(existing ?? {}, row, { ignoreKeys: ['updatedAt', 'createdAt'] }),
      metadata: { changedKeys: Object.keys(body) },
      clientIp: clientIP,
    });

    log.info('Orchestration settings updated', {
      adminId: session.user.id,
      changedKeys: Object.keys(body),
      globalCapSet: row.globalMonthlyBudgetUsd !== null,
    });

    return successResponse({
      ...hydrateSettings(row),
      escalationVersion: escalationVersion(row.escalationConfig),
    });
  },
  { writesSharedSettings: true }
);
