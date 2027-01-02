/**
 * Inbound Trigger — start a workflow from a third-party system (Slack,
 * Postmark, generic-HMAC).
 *
 * POST /api/v1/inbound/:channel/:slug
 *
 * Flow:
 *   1. Bootstrap adapters (idempotent module-level call).
 *   2. Resolve adapter by `:channel`. Missing → 404.
 *   3. Read raw body once. Try JSON parse (best-effort).
 *   4. If adapter has `handleHandshake` and it returns a Response, return it.
 *   5. Lookup `AiWorkflowTrigger` by (channel, workflow.slug, isEnabled).
 *      Missing or workflow inactive → 404. Nothing has authenticated yet,
 *      so no org has been entered: the lookup runs under the credential-lookup
 *      scope (`runAsCredentialLookup`) — that one read — and the workflow's org, put
 *      through the credential read rule (`resolveCredentialOrg`), is the
 *      org the rest of the request runs inside (`runAsOrg`, source
 *      `inbound-trigger`). A workflow whose org is suspended, or carries
 *      none at `multi`, is the same 404 (§107 t-708). `AiWorkflow.slug` is
 *      global — it is this URL segment — so the lookup is unambiguous.
 *   6. Adapter `verify` against raw body. Failure → 401.
 *   7. Adapter `normalise` → channel-agnostic payload.
 *   8. Optional event-type filter from `trigger.metadata.eventTypes`.
 *      Filtered out → 200 `{skipped: 'event_type_filtered'}`.
 *   9. Insert `AiWorkflowExecution` (status `pending`, triggerSource pinned).
 *      Unique violation on (workflowId, triggerExternalId) → 200 `{deduped: true}`.
 *  10. Best-effort `lastFiredAt` update, audit log entry, background engine
 *      drain, which keeps itself alive past the response (t-846).
 *  11. Return 202 `{executionId}`.
 *
 * See `.context/orchestration/inbound-triggers.md` for the full guide.
 */

import type { NextRequest } from 'next/server';
import { Prisma } from '@prisma/client';
import { isUniqueViolationOn, UNIQUE_CONSTRAINTS } from '@/lib/db/unique-violation';
import { z } from 'zod';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { successResponse, errorResponse } from '@/lib/api/responses';
import { recordFailure } from '@/lib/errors/failure';
import { inboundLimiter, createRateLimitResponse } from '@/lib/security/rate-limit';
import { getClientIP } from '@/lib/security/ip';
import { slugSchema } from '@/lib/validations/common';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { WorkflowStatus } from '@/types/orchestration';
import { workflowDefinitionSchema } from '@/lib/validations/orchestration';
import { drainEngine } from '@/lib/orchestration/scheduling/scheduler';
import { resolvePersistedScope } from '@/lib/orchestration/scope';
import { resolveMaxCostPerExecution } from '@/lib/orchestration/llm/cost-caps';
import { bootstrapInboundAdapters } from '@/lib/orchestration/inbound/bootstrap';
import { getInboundAdapter } from '@/lib/orchestration/inbound/registry';
import { resolveConversation } from '@/lib/orchestration/inbound/conversation-resolver';
import { noteMaintenanceWork } from '@/lib/orchestration/maintenance/idle-gate';
import { runAsCredentialLookup, runAsOrg } from '@/lib/tenancy/context';
import { isOrgRefusal, resolveCredentialOrg } from '@/lib/tenancy/entry';

/**
 * The invocation's budget, including the run drained after the response
 * (t-846). 300 s as on the maintenance tick. A run cut off by it is recovered
 * by a later tick: a `pending` row by the pending sweep, a `running` one by the
 * orphan sweep once its lease lapses, which uses one of its recovery attempts.
 */
export const maxDuration = 300;

// Module-level bootstrap. Idempotent — first call registers adapters from env.
bootstrapInboundAdapters();

const channelSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/, 'invalid channel');
const triggerSlugSchema = slugSchema.pipe(z.string().max(100));

interface TriggerMetadata {
  /** Optional allow-list of normalised eventType values. Empty/missing = accept all. */
  eventTypes?: string[];
  /**
   * Optional agent id that owns conversations created from this trigger
   * (Twilio / WhatsApp Cloud). Required to populate `AiConversation` for
   * inbound messages — without it the workflow still runs, but no
   * conversation row is created and outbound replies cannot be addressed.
   * Slack / generic-HMAC inbound traffic ignores this field.
   */
  conversationAgentId?: string;
}

function parseMetadata(raw: unknown): TriggerMetadata {
  if (!raw || typeof raw !== 'object') return {};
  const md = raw as Record<string, unknown>;
  const out: TriggerMetadata = {};
  if (Array.isArray(md.eventTypes)) {
    out.eventTypes = md.eventTypes.filter((v): v is string => typeof v === 'string');
  }
  if (typeof md.conversationAgentId === 'string' && md.conversationAgentId.length > 0) {
    out.conversationAgentId = md.conversationAgentId;
  }
  return out;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ channel: string; slug: string }> }
): Promise<Response> {
  const { channel, slug } = await params;
  const clientIP = getClientIP(request);

  // Rate limit — keyed by (channel + IP). Prevents one channel's burst from
  // starving the others; same IP can still hit different channels independently.
  const rateLimit = inboundLimiter.check(`inbound:${channel}:${clientIP}`);
  if (!rateLimit.success) return createRateLimitResponse(rateLimit);

  if (!channelSchema.safeParse(channel).success) {
    return errorResponse('Invalid channel', { code: 'NOT_FOUND', status: 404 });
  }
  if (!triggerSlugSchema.safeParse(slug).success) {
    return errorResponse('Invalid workflow slug', { code: 'NOT_FOUND', status: 404 });
  }

  const adapter = getInboundAdapter(channel);
  if (!adapter) {
    // Channel has no registered adapter. 404 (not 503) so probes can't
    // distinguish "channel doesn't exist" from "channel temporarily disabled".
    return errorResponse('Inbound channel not configured', {
      code: 'NOT_FOUND',
      status: 404,
    });
  }

  // Read raw body once. Empty body is allowed for some channels' probes,
  // so we don't fail here — the adapter decides via verify().
  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch (err) {
    logger.warn('Inbound: failed to read request body', {
      channel,
      slug,
      error: err instanceof Error ? err.message : String(err),
    });
    return errorResponse('Bad request', { code: 'VALIDATION_ERROR', status: 400 });
  }

  let bodyParsed: unknown = null;
  if (rawBody.length > 0) {
    try {
      bodyParsed = JSON.parse(rawBody);
    } catch {
      // Not JSON. Some channels (Slack url_verification) always send JSON,
      // but we don't fail here — verify() will decide.
    }
  }

  // Handshake short-circuit (Slack url_verification). Runs BEFORE trigger
  // lookup so the app-install probe succeeds even if no trigger exists yet.
  if (adapter.handleHandshake) {
    const handshakeResponse = adapter.handleHandshake(bodyParsed);
    if (handshakeResponse) {
      logger.info('Inbound: handshake handled', { channel, slug });
      return handshakeResponse;
    }
  }

  // Resolve trigger → workflow → published version. No org has been entered
  // yet — the trigger row is what tells us which — so this one read runs
  // under the credential-lookup scope, and everything after it inside the
  // workflow's org.
  const trigger = await runAsCredentialLookup('inbound-trigger', () =>
    prisma.aiWorkflowTrigger.findFirst({
      where: {
        channel,
        isEnabled: true,
        workflow: { slug, isActive: true },
      },
      include: TRIGGER_INCLUDE,
    })
  );

  if (!trigger) {
    return errorResponse('Trigger not found', { code: 'NOT_FOUND', status: 404 });
  }

  const entry = resolveCredentialOrg(
    { orgId: trigger.workflow.orgId, orgStatus: trigger.workflow.org?.status ?? null },
    'inbound-trigger'
  );
  if (isOrgRefusal(entry)) {
    // The same answer as no trigger: a refusal names nothing.
    logger.warn('Inbound: trigger cannot enter its org', {
      channel,
      slug,
      triggerId: trigger.id,
      refused: entry.refused,
    });
    return errorResponse('Trigger not found', { code: 'NOT_FOUND', status: 404 });
  }

  return runAsOrg(
    entry.orgId,
    () => fireTrigger(request, { channel, slug, clientIP, rawBody, bodyParsed, adapter, trigger }),
    { source: entry.source }
  );
}

/** The trigger row as step 5 reads it, with the workflow facts the run needs. */
const TRIGGER_INCLUDE = {
  workflow: {
    select: {
      id: true,
      slug: true,
      orgId: true,
      org: { select: { status: true } },
      maxCostPerExecutionUsd: true,
      publishedVersion: { select: { id: true, snapshot: true } },
    },
  },
} satisfies Prisma.AiWorkflowTriggerInclude;
type ResolvedTrigger = Prisma.AiWorkflowTriggerGetPayload<{ include: typeof TRIGGER_INCLUDE }>;

/**
 * Steps 6–11: verify, normalise, enqueue, ack — inside the workflow's org,
 * so every row this request writes is stamped with it and the engine drain
 * it starts inherits the scope.
 */
async function fireTrigger(
  request: NextRequest,
  {
    channel,
    slug,
    clientIP,
    rawBody,
    bodyParsed,
    adapter,
    trigger,
  }: {
    channel: string;
    slug: string;
    clientIP: string;
    rawBody: string;
    bodyParsed: unknown;
    adapter: NonNullable<ReturnType<typeof getInboundAdapter>>;
    trigger: ResolvedTrigger;
  }
): Promise<Response> {
  if (!trigger.workflow.publishedVersion) {
    logger.warn('Inbound: workflow has no published version', {
      channel,
      slug,
      workflowId: trigger.workflow.id,
    });
    return errorResponse('Workflow has no published version', {
      code: 'NOT_FOUND',
      status: 404,
    });
  }

  // Verify. Adapters MUST NOT throw — but we wrap anyway as defence in depth.
  let verifyResult;
  try {
    verifyResult = await adapter.verify(request, {
      signingSecret: trigger.signingSecret,
      metadata: (trigger.metadata as Record<string, unknown>) ?? {},
      rawBody,
    });
  } catch (err) {
    logger.error(
      'Inbound: adapter.verify threw',
      err instanceof Error ? err : new Error(String(err)),
      { channel, slug }
    );
    return errorResponse('Unauthorized', { code: 'UNAUTHORIZED', status: 401 });
  }

  if (!verifyResult.valid) {
    // Log the structured reason; never surface it in the response so attackers
    // can't probe which check failed.
    logger.warn('Inbound: signature verification failed', {
      channel,
      slug,
      reason: verifyResult.reason,
      clientIP,
    });
    return errorResponse('Unauthorized', { code: 'UNAUTHORIZED', status: 401 });
  }

  // Normalise. Adapters MUST NOT perform I/O here. `rawBody` is passed so
  // form-encoded adapters (Twilio) can parse — `bodyParsed` is null for
  // non-JSON bodies.
  const normalised = adapter.normalise(bodyParsed, request.headers, rawBody);

  // Optional event-type allow-list (per-trigger metadata).
  const metadata = parseMetadata(trigger.metadata);
  if (
    metadata.eventTypes &&
    metadata.eventTypes.length > 0 &&
    normalised.eventType &&
    !metadata.eventTypes.includes(normalised.eventType)
  ) {
    logger.info('Inbound: event filtered out by trigger metadata', {
      channel,
      slug,
      eventType: normalised.eventType,
    });
    return successResponse({ skipped: 'event_type_filtered' });
  }

  // Prefer the externalId from verify (e.g. when an adapter derives it from
  // signed material) and fall back to the body-derived value (Slack event_id,
  // Postmark MessageID, generic-HMAC body.eventId).
  const externalId = verifyResult.externalId ?? normalised.externalId ?? null;

  // Dedup scope depends on whether the channel uses a shared signing secret.
  //   - slack / postmark: ONE secret per Sunrise instance, signing envelope does NOT
  //     bind the workflow URL, so a captured request can be replayed against any
  //     other workflow on the same channel. Dedup must be channel-global.
  //   - hmac: per-trigger secret, so a captured request only verifies on the
  //     trigger it was originally intended for. Dedup stays workflow-scoped to
  //     allow unrelated triggers to legitimately reuse the same eventId.
  const dedupKey =
    externalId == null
      ? null
      : channel === 'hmac'
        ? `hmac:${trigger.workflow.id}:${externalId}`
        : `${channel}:${externalId}`;

  // Validate definition before inserting; bail with 500 if the published
  // snapshot is invalid (operator error — surface it).
  const defParsed = workflowDefinitionSchema.safeParse(trigger.workflow.publishedVersion.snapshot);
  if (!defParsed.success) {
    const reference = recordFailure('Inbound: invalid workflow definition snapshot', undefined, {
      request,
      meta: { channel, slug, workflowId: trigger.workflow.id },
    });
    return errorResponse('Workflow definition invalid', {
      code: 'INTERNAL_ERROR',
      status: 500,
      reference,
    });
  }

  // Every row this request writes is SYSTEM-OWNED: `userId = null`, not the
  // operator who configured the trigger (#502).
  //
  // Nobody with an account here caused this run. The payload belongs to
  // whoever sent the message — a phone number and message body from Twilio,
  // From/Subject/body and base64 attachments from Postmark. Attributing that
  // to the operator had two live consequences: `AiConversation.userId` and
  // `AiWorkflowExecution.userId` are `onDelete: Cascade`, so erasing one
  // operator destroyed every third party's correspondence routed through
  // their triggers; and a subject-access export handed that same operator a
  // stranger's phone number and email bodies labelled as their own data.
  //
  // Attribution is not lost — `triggerSource` records the channel, and
  // `AiWorkflowTrigger.createdBy` still names the operator on the trigger
  // row itself, which is where "who set this up" belongs.
  const triggerSource = `inbound:${channel}`;

  // Conversation enrichment — only for adapters that carry a real end-user
  // identity (Twilio, WhatsApp Cloud) AND a trigger metadata that names the
  // conversation-owning agent. Slack / Postmark / generic-HMAC skip this
  // block because they don't set the conversation-key fields. Triggers
  // without `metadata.conversationAgentId` skip too — workflow still runs,
  // but no conversation row is created (the outbound capability will
  // surface `no_inbound_channel` if invoked).
  let resolvedConversationId: string | null = null;
  let optOutStateChanged = false;
  if (
    normalised.conversationChannel &&
    normalised.conversationProvider &&
    normalised.fromAddress &&
    metadata.conversationAgentId
  ) {
    try {
      const inboundText =
        typeof (normalised.payload as { text?: unknown })?.text === 'string'
          ? (normalised.payload as { text: string }).text
          : undefined;
      const resolved = await resolveConversation({
        agentId: metadata.conversationAgentId,
        // System-owned: the thread carries a third party's messages and
        // their phone number or email address. It is not the operator's
        // personal data just because they configured the channel — see the
        // block comment above `triggerSource` below (#502).
        userId: null,
        channel: normalised.conversationChannel,
        provider: normalised.conversationProvider,
        fromAddress: normalised.fromAddress,
        text: inboundText,
      });
      resolvedConversationId = resolved.conversationId;
      optOutStateChanged = resolved.optOutStateChanged;
    } catch (err) {
      // Conversation resolution is best-effort — log and continue. The
      // workflow can still run; the outbound capability will return
      // `no_inbound_channel` cleanly if conv enrichment failed.
      logger.warn('Inbound: conversation resolver failed; proceeding without it', {
        channel,
        slug,
        resolverError: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const inputData: Prisma.InputJsonValue = {
    trigger: normalised.payload as Prisma.InputJsonValue,
    triggerMeta: {
      channel: normalised.channel,
      eventType: normalised.eventType ?? null,
      externalId,
      ...(resolvedConversationId ? { conversationId: resolvedConversationId } : {}),
      ...(optOutStateChanged ? { optOutStateChanged: true } : {}),
    },
  };

  // Cap resolution for the inbound-triggered run: no caller override,
  // fall through to workflow default then org-wide default. Inbound
  // channels (Slack / Postmark / generic HMAC) are the canonical case
  // for needing a cap — without one, a hostile or buggy upstream that
  // floods the endpoint can rack up cost before the rate limiter or
  // dedup window catches it.
  const orgSettings = await prisma.aiOrchestrationSettings.findUnique({
    where: { slug: 'global' },
    select: { defaultMaxCostPerExecutionUsd: true },
  });
  const effectiveBudgetLimitUsd = resolveMaxCostPerExecution({
    callerOverride: null,
    workflowDefault: trigger.workflow.maxCostPerExecutionUsd,
    settingsDefault: orgSettings?.defaultMaxCostPerExecutionUsd ?? null,
  });

  // Resolve the run's scope from two sources, both run through the shared
  // validate-on-read guard (drop-to-unscoped + warn on malformed):
  //   - `trigger.scope`   — operator-configured static scope (higher trust).
  //   - `normalised.scope` — adapter-derived from the verified payload (lower
  //     trust: adapters aren't trusted to return well-formed data). Tagged
  //     `source: 'adapter'` so a dropped-scope warning is attributable.
  // Shallow-merge with the static scope last so the operator's config wins on
  // key conflicts — an adapter may fill in keys the operator didn't pin, but
  // cannot override one they did.
  const triggerScope = resolvePersistedScope(trigger.scope, { triggerId: trigger.id });
  const adapterScope = resolvePersistedScope(normalised.scope, {
    triggerId: trigger.id,
    channel,
    slug,
    source: 'adapter',
  });
  const scope =
    adapterScope !== undefined || triggerScope !== undefined
      ? { ...adapterScope, ...triggerScope }
      : undefined;

  let executionId: string;
  try {
    const execution = await prisma.aiWorkflowExecution.create({
      data: {
        workflowId: trigger.workflow.id,
        versionId: trigger.workflow.publishedVersion.id,
        status: WorkflowStatus.PENDING,
        inputData,
        executionTrace: [],
        // System-owned — see the `triggerSource` block above. `inputData`
        // holds the adapter payload verbatim, so this row is the one whose
        // mis-attribution leaked hardest.
        userId: null,
        triggerSource,
        triggerExternalId: externalId,
        // The conversation this run replies on, the only one
        // `send_message_to_channel` lets it send to (t-770). The route
        // resolved it from the verified inbound, so no sender text names it.
        ...(resolvedConversationId ? { replyConversationId: resolvedConversationId } : {}),
        dedupKey,
        ...(scope ? { scope } : {}),
        ...(effectiveBudgetLimitUsd !== undefined
          ? { budgetLimitUsd: effectiveBudgetLimitUsd }
          : {}),
      },
    });
    executionId = execution.id;
    // A `pending` execution's recovery sweep is tick-owned, so the idle gate
    // must not be allowed to skip past it (#442).
    noteMaintenanceWork('inbound-trigger-execution');
  } catch (err) {
    if (isUniqueViolationOn(err, UNIQUE_CONSTRAINTS.workflowExecutionDedupKey)) {
      // Replay — vendor re-sent an event we've already enqueued.
      logger.info('Inbound: replay deduped', { channel, slug, externalId });
      return successResponse({ deduped: true });
    }
    const reference = recordFailure('Inbound: failed to insert execution', err, {
      request,
      meta: { channel, slug },
    });
    return errorResponse('Failed to enqueue execution', {
      code: 'INTERNAL_ERROR',
      status: 500,
      reference,
    });
  }

  // Best-effort lastFiredAt + audit log. Failures here must not affect the ack.
  void prisma.aiWorkflowTrigger
    .update({ where: { id: trigger.id }, data: { lastFiredAt: new Date() } })
    .catch((updErr: unknown) => {
      logger.warn('Inbound: failed to update lastFiredAt', {
        triggerId: trigger.id,
        error: updErr instanceof Error ? updErr.message : String(updErr),
      });
    });

  logAdminAction({
    // The actor is the upstream system, not the operator who configured the
    // trigger — they did not fire it, and `clientIp` below is the caller's,
    // not theirs. `entityId` still points at their trigger row.
    userId: null,
    action: 'workflow_trigger.fire',
    entityType: 'workflow_trigger',
    entityId: trigger.id,
    entityName: trigger.name,
    metadata: {
      channel,
      workflowSlug: slug,
      executionId,
      eventType: normalised.eventType ?? null,
      externalId,
    },
    clientIp: clientIP,
  });

  // Drain the engine in the background so the workflow starts immediately
  // rather than waiting for the next maintenance tick. drainEngine keeps
  // itself alive past the 202 (t-846). Mirrors the schedule dispatch pattern;
  // identical crash handling on failure.
  // The run's user context moves in lockstep with the row above: passing
  // the operator's id here would leave the memory and scope layers treating
  // a stranger's message as that operator's session. With `null`, the
  // `user_memory` capability returns its `no_user_context` error instead of
  // reading or writing one person's remembered facts from another's traffic.
  void drainEngine(
    executionId,
    trigger.workflow,
    defParsed.data,
    inputData,
    null,
    trigger.workflow.publishedVersion.id
  );

  logger.info('Inbound: trigger fired', {
    channel,
    slug,
    triggerId: trigger.id,
    executionId,
    externalId,
  });

  return successResponse(
    { executionId, channel, workflowSlug: slug, status: 'pending' },
    undefined,
    { status: 202 }
  );
}

/**
 * GET — webhook URL-ownership verification (Meta WhatsApp Cloud).
 *
 * Meta verifies a webhook URL via a GET request with
 * `hub.mode=subscribe&hub.verify_token=X&hub.challenge=Y` BEFORE any
 * trigger row exists. We dispatch to the adapter's optional
 * `handleVerificationGet` method without consulting `AiWorkflowTrigger`
 * (there's nothing to consult — the partner is registering the URL).
 *
 * Adapters that don't expose this method (Slack, Postmark, generic-HMAC,
 * Twilio) → 405. Adapters that do (WhatsApp Cloud) → response from the
 * adapter (200 with challenge body, or 403 on wrong token).
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ channel: string; slug: string }> }
): Promise<Response> {
  const { channel, slug } = await params;
  const clientIP = getClientIP(request);

  // Separate rate-limit bucket from POST so GET verification probes can't
  // exhaust the POST budget.
  const rateLimit = inboundLimiter.check(`inbound-get:${channel}:${clientIP}`);
  if (!rateLimit.success) return createRateLimitResponse(rateLimit);

  if (!channelSchema.safeParse(channel).success) {
    return errorResponse('Invalid channel', { code: 'NOT_FOUND', status: 404 });
  }
  if (!triggerSlugSchema.safeParse(slug).success) {
    return errorResponse('Invalid workflow slug', { code: 'NOT_FOUND', status: 404 });
  }

  const adapter = getInboundAdapter(channel);
  if (!adapter) {
    return errorResponse('Inbound channel not configured', {
      code: 'NOT_FOUND',
      status: 404,
    });
  }

  if (!adapter.handleVerificationGet) {
    return errorResponse('Method Not Allowed', { code: 'METHOD_NOT_ALLOWED', status: 405 });
  }

  const response = adapter.handleVerificationGet(request);
  if (response === null) {
    return errorResponse('Bad Request', { code: 'BAD_REQUEST', status: 400 });
  }

  logger.info('Inbound: GET verification handshake', {
    channel,
    slug,
    status: response.status,
    clientIP,
  });

  return response;
}
