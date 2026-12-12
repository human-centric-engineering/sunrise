/**
 * Cost Tracker
 *
 * Computes the USD cost of an LLM operation using the model registry,
 * writes granular cost rows to `AiCostLog`, aggregates spend by agent,
 * and enforces the monthly budgets: the agent's, its org's, and the global
 * cap.
 *
 * Local models always cost \$0 — we still record their token counts for
 * benchmarking, but `isLocal: true` rows contribute nothing to spend.
 *
 * `logCost` is intentionally forgiving: a Prisma write failure is
 * logged and surfaced to the caller as `null` rather than thrown,
 * because a chat response should never be lost due to an accounting
 * failure. Callers that need strict behaviour can check the return
 * value.
 *
 * Platform-agnostic: no Next.js imports.
 */

import type { AiCostLog, Prisma } from '@/types/prisma';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { keepRunningAfterResponse } from '@/lib/api/after-response';
import { chargeCostRowQuietly, chargeableAtCall } from '@/lib/billing/balance/charge';
import { orgIdForCall } from '@/lib/tenancy/context';
import { ENTITLEMENT_KEY_PATTERN } from '@/lib/validations/tenancy';
import { getAvailableModels, getModel } from '@/lib/orchestration/llm/model-registry';
import { codeExecutionCostUsd as codeExecutionCostUsdOf } from '@/lib/orchestration/llm/code-execution';
import { touchAgentLastActive } from '@/lib/orchestration/agents/touch-last-active';
import {
  globalCapStateOrSkip,
  noteSpend,
  orgCapStateOrSkip,
  utcMonthStart,
} from '@/lib/orchestration/llm/spend-caps';
import type { AgentCostSummary, CostOperation, LocalSavingsResult } from '@/types/orchestration';
import {
  WEB_SEARCH_USD_PER_REQUEST,
  type LlmUsage,
  type ModelInfo,
} from '@/lib/orchestration/llm/types';

/** Computed cost breakdown for a single operation. */
export interface ComputedCost {
  inputCostUsd: number;
  outputCostUsd: number;
  totalCostUsd: number;
  /** True when the model was resolved from the local tier. */
  isLocal: boolean;
  /**
   * Set when no rate was available — the model is not in the registry, or
   * its only source is a matrix row with no cost. The zeros above then mean
   * "not priced", not "free"; `logCost` records that on the row.
   */
  unpriced?: true;
  /**
   * The part of `totalCostUsd` that paid for the provider's own web searches
   * (`LlmUsage.webSearchRequests`), billed per search rather than per token.
   * Neither input nor output, so it is in the total only. Absent when the
   * call ran none.
   */
  webSearchCostUsd?: number;
  /**
   * The part of `totalCostUsd` that paid for the provider's own code runs
   * (`LlmUsage.codeExecution`), billed by container time. An estimate (see
   * `code-execution.ts`). In the total only; absent when the call ran none.
   */
  codeExecutionCostUsd?: number;
}

/**
 * Whisper pricing — USD per minute of input audio.
 *
 * Hardcoded for v1 because OpenAI Whisper is the only audio model the
 * platform currently routes to; per-minute pricing makes a per-token
 * column on `AiProviderModel` the wrong shape. When a second audio
 * provider lands (Deepgram, ElevenLabs, etc.), promote this to a
 * `pricePerMinuteUsd` column on `AiProviderModel` and look it up by
 * model id like the chat path does.
 */
export const WHISPER_USD_PER_MINUTE = 0.006;

/**
 * Flat per-image attachment cost. Picked at OpenAI's low-detail tile
 * price (~$0.001275 / image) — chosen because GPT-4o low-detail is the
 * cheapest vision-capable endpoint among the seeded models and the
 * point of this row is to track platform-level overhead, not the
 * underlying token spend (which rolls up under the chat row).
 *
 * v2: promote to a per-row `pricePerImageUsd` column on
 * `AiProviderModel` and resolve per model id when per-tile precision
 * becomes worth the complexity.
 */
export const IMAGE_USD_PER_IMAGE = 0.001275;

/**
 * Flat per-PDF attachment cost. Anthropic charges ~$0.0048 per page
 * for native PDF processing; we use a conservative single-page average
 * for v1 (most worked examples — boiler plates, planning notices —
 * are one to three pages).
 */
export const PDF_USD_PER_PDF = 0.005;

/**
 * Embedding model rates in USD per million input tokens.
 *
 * Hardcoded for v1 because the runtime `getModel(...)` lookup is sourced
 * from OpenRouter's chat-completion catalogue, which doesn't carry
 * embedding models. Mirrors the seed values in
 * `prisma/seeds/009-provider-models.ts` so admins running the seeded
 * registry see the same numbers in cost reports.
 *
 * A model missing from this map is priced from the model registry, which
 * carries the Model Matrix's `costPerMillionTokens` (Google, Mistral and
 * Cohere embeddings are priced there, not here). A model neither prices is
 * recorded at $0 for volume tracking and marked unpriced. Local providers (Ollama nomic-embed-text,
 * etc.) are intentionally absent: the `provider.isLocal` flag flips them
 * to `isLocal: true` in `logCost` so they always cost $0.
 */
export const EMBEDDING_USD_PER_MILLION_TOKENS: Record<string, number> = {
  'text-embedding-3-small': 0.02,
  'text-embedding-3-large': 0.13,
  'text-embedding-ada-002': 0.1,
  'voyage-3': 0.06,
  'voyage-3-lite': 0.02,
  'voyage-large-2': 0.12,
  'voyage-code-2': 0.12,
};

/**
 * Compute the USD cost of an embedding call from the model id and the
 * input-token count reported by the provider's `usage.prompt_tokens`.
 * The rate comes from `EMBEDDING_USD_PER_MILLION_TOKENS` first — the exact
 * list price for the models it names — then from the registry, whose
 * single matrix rate is exactly an embedding's one rate. A model neither
 * prices returns zeroed costs with `unpriced: true`, so it still produces
 * an `AiCostLog` row for volume tracking, marked as unknown, not free.
 *
 * Returns `isLocal: false` unless the registry lists the model at the local
 * tier, as `calculateCost` does — "rate unknown" is NOT "local". The
 * caller is responsible for setting `isLocal` from `provider.isLocal`
 * (true Ollama-style local models) via `logCost`'s OR. An earlier
 * version inferred local-ness from a zero rate, which incorrectly
 * tagged unmapped cloud embeddings (a brand-new OpenAI/Voyage model
 * the rate table hasn't caught up with) as local and polluted the
 * `calculateLocalSavings` report.
 */
export function calculateEmbeddingCost(modelId: string, inputTokens: number): ComputedCost {
  if (!Number.isFinite(inputTokens) || inputTokens <= 0) {
    return { inputCostUsd: 0, outputCostUsd: 0, totalCostUsd: 0, isLocal: false };
  }
  let ratePerMillion = EMBEDDING_USD_PER_MILLION_TOKENS[modelId];
  if (ratePerMillion === undefined) {
    const model = getModel(modelId);
    if (model?.tier === 'local') {
      return { inputCostUsd: 0, outputCostUsd: 0, totalCostUsd: 0, isLocal: true };
    }
    if (!model || model.pricingUnknown) {
      // Debug, not warn: this runs on every knowledge search, twice (the
      // embedder and `logCost` both cost the call), and the row it produces
      // already says `pricing: 'unknown'`.
      logger.debug('Embedding cost: model has no price, treating as zero cost', {
        model: modelId,
      });
      return { inputCostUsd: 0, outputCostUsd: 0, totalCostUsd: 0, isLocal: false, unpriced: true };
    }
    ratePerMillion = model.inputCostPerMillion;
  }
  const totalCostUsd = (inputTokens / 1_000_000) * ratePerMillion;
  return {
    inputCostUsd: totalCostUsd,
    outputCostUsd: 0,
    totalCostUsd,
    isLocal: false,
  };
}

/** Parameters for `logCost`. */
export interface LogCostParams {
  agentId?: string;
  conversationId?: string;
  workflowExecutionId?: string;
  model: string;
  provider: string;
  /** Every input token, cached or not (`LlmUsage.inputTokens`). */
  inputTokens: number;
  outputTokens: number;
  /** The subset of `inputTokens` read from the prompt cache. */
  cacheReadTokens?: number;
  /** The subset of `inputTokens` written to the prompt cache. */
  cacheWriteTokens?: number;
  /** The tier that served the call, when priced apart (`LlmUsage.serviceTier`). */
  serviceTier?: LlmUsage['serviceTier'];
  /** The provider's own web searches the call ran (`LlmUsage.webSearchRequests`). */
  webSearchRequests?: number;
  /** The provider's own code runs the call made (`LlmUsage.codeExecution`). */
  codeExecution?: LlmUsage['codeExecution'];
  operation: CostOperation;
  /**
   * Audio duration in milliseconds — required when `operation` is
   * `'transcription'`, ignored otherwise. Whisper is billed per minute
   * of input audio, not per token, so the per-row cost derives from
   * this field rather than the token counts.
   */
  durationMs?: number;
  /**
   * Image attachment count — required when `operation` is `'vision'`
   * and the request carried any `image/*` attachments. Cost rolls up
   * as `imageCount × IMAGE_USD_PER_IMAGE`. Stamped into the metadata
   * column so analytics can split image vs PDF contribution.
   */
  imageCount?: number;
  /**
   * PDF / document attachment count — required when `operation` is
   * `'vision'` and the request carried any `application/pdf`
   * attachments. Cost rolls up as `pdfCount × PDF_USD_PER_PDF`.
   * Stamped into the metadata column alongside `imageCount`.
   */
  pdfCount?: number;
  /** Explicit override; otherwise inferred from the model registry tier. */
  isLocal?: boolean;
  /**
   * The call went out on the org's own vendor key (§137): pass
   * `usesOrgOwnKey(provider)` for the provider the call was made on. The
   * vendor bills the org for it, so the row is left out of the org's and the
   * global monthly caps and shown apart in the cost reports; the agent's cap
   * still counts it. Omitted means the platform's key. Every caller that makes
   * a vendor call passes it (`tests/unit/lib/orchestration/llm/cost-log-own-key.test.ts`).
   */
  ownKey?: boolean;
  metadata?: Record<string, unknown>;
  /**
   * OTEL trace correlation. Set when a non-default tracer is registered and
   * the call site has an active span. Empty strings (returned by the no-op
   * tracer) are normalised to `undefined` so historical analytics queries
   * filtering on `WHERE traceId IS NULL` keep working.
   */
  traceId?: string;
  spanId?: string;
  /**
   * Who incurred this cost, when a person did. Accepts `null` so a caller can
   * forward a context that is legitimately user-less (`ctx.userId`,
   * `context.userId`) without branching at every call site — a scheduled
   * workflow run and a user-triggered one then use the identical line, and
   * the null falls out of the context rather than being decided here.
   *
   * Null/empty is normalised away before the write, so a row either carries a
   * real user or carries none. See the column's own note in
   * `orchestration-providers.prisma` for which paths are legitimately
   * user-less.
   */
  userId?: string | null;
  /**
   * What the app is charging this call as (§144 t-1216): a short key of its
   * own, such as `report_draft`, made of lower-case letters, digits and
   * underscores. Stored in the row's metadata (`activity`) and copied to the
   * ledger entry that charges it, which is what the org's billing groups by.
   * Left out, the entry shows the row's `operation`. A key that is not one
   * is dropped, logged.
   */
  activity?: string;
}

/**
 * Compute the USD cost of a transcription operation given an audio
 * duration. Returns zeroed costs for non-positive durations so a
 * provider returning `duration: 0` (no usage info) records as $0
 * rather than NaN.
 */
export function calculateTranscriptionCost(durationMs: number): ComputedCost {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return { inputCostUsd: 0, outputCostUsd: 0, totalCostUsd: 0, isLocal: false };
  }
  const totalCostUsd = (durationMs / 60_000) * WHISPER_USD_PER_MINUTE;
  return {
    inputCostUsd: totalCostUsd,
    outputCostUsd: 0,
    totalCostUsd,
    isLocal: false,
  };
}

/**
 * Compute the USD cost of an attachment-bearing chat turn given image
 * and PDF counts. Flat per-attachment pricing for v1. Negative or
 * non-finite counts collapse to zero so a buggy caller can't produce
 * NaN cost rows.
 */
export function calculateAttachmentCost(imageCount: number, pdfCount: number): ComputedCost {
  const safeImages = Number.isFinite(imageCount) && imageCount > 0 ? Math.floor(imageCount) : 0;
  const safePdfs = Number.isFinite(pdfCount) && pdfCount > 0 ? Math.floor(pdfCount) : 0;
  const totalCostUsd = safeImages * IMAGE_USD_PER_IMAGE + safePdfs * PDF_USD_PER_PDF;
  return {
    inputCostUsd: totalCostUsd,
    outputCostUsd: 0,
    totalCostUsd,
    isLocal: false,
  };
}

/** Budget snapshot returned by `checkBudget`. */
export interface BudgetStatus {
  withinBudget: boolean;
  /** The agent's month-to-date spend, its calls on the org's own key included. */
  spent: number;
  limit: number | null;
  remaining: number | null;
  /** Set when the agent's own spend has met or passed its `monthlyBudgetUsd`. */
  agentCapExceeded?: boolean;
  /**
   * Set when the singleton `AiOrchestrationSettings.globalMonthlyBudgetUsd`
   * has been met or exceeded by the combined spend of *all* agents this
   * calendar month. Distinguishes a global cap breach from a per-agent one
   * so the chat handler can emit a more specific error code.
   */
  globalCapExceeded?: boolean;
  /**
   * Set when the agent's org has a cap of its own (`Org.settings.quotas
   * .monthlyBudgetUsd`, §110 t-788): the cap and the org's spend in its
   * budget window (the UTC month unless the app registers one, t-1150).
   * Absent when the org has none, which is the default.
   */
  org?: { limit: number; spent: number };
  /** Set when the org's spend in its budget window has met or passed its cap. */
  orgCapExceeded?: boolean;
}

// The org and global caps live in `spend-caps.ts`, which the provider manager's
// call-time gate also reads. Re-exported for the surfaces that show them.
export {
  getGlobalCapState,
  getMonthToDateGlobalSpend,
  type GlobalCapState,
} from '@/lib/orchestration/llm/spend-caps';

/**
 * Compute the USD cost of an operation for the given model and token
 * counts. Returns zeroed costs for local models, and zeroed costs marked
 * `unpriced` for a model with no rate (not in the registry, or registered
 * from a matrix row with a null cost) — logging a warning so it can be added.
 */
export function calculateCost(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
  usage: PricedUsage = {}
): ComputedCost {
  let cost = calculateTokenCost(modelId, inputTokens, outputTokens, usage);
  // Billed whatever the model's token pricing: an unknown or unpriced model
  // still paid for its searches and its code runs.
  const searches = usage.webSearchRequests;
  if (searches !== undefined && Number.isFinite(searches) && searches > 0) {
    const webSearchCostUsd = searches * WEB_SEARCH_USD_PER_REQUEST;
    cost = { ...cost, totalCostUsd: cost.totalCostUsd + webSearchCostUsd, webSearchCostUsd };
  }
  const codeExecutionCostUsd = usage.codeExecution
    ? codeExecutionCostUsdOf(usage.codeExecution)
    : 0;
  if (Number.isFinite(codeExecutionCostUsd) && codeExecutionCostUsd > 0) {
    cost = {
      ...cost,
      totalCostUsd: cost.totalCostUsd + codeExecutionCostUsd,
      codeExecutionCostUsd,
    };
  }
  return cost;
}

function calculateTokenCost(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
  usage: PricedUsage
): ComputedCost {
  if (
    !Number.isFinite(inputTokens) ||
    inputTokens < 0 ||
    !Number.isFinite(outputTokens) ||
    outputTokens < 0
  ) {
    logger.warn('Invalid token counts, treating as zero cost', {
      modelId,
      inputTokens,
      outputTokens,
    });
    return { inputCostUsd: 0, outputCostUsd: 0, totalCostUsd: 0, isLocal: false };
  }

  const model = getModel(modelId);
  if (!model) {
    logger.warn('Cost calculation: unknown model, treating as zero cost', { model: modelId });
    // "Rate unknown" is NOT "local". An earlier version returned
    // `isLocal: true` here, which silently flagged every unmapped cloud
    // model (gpt-5, new OpenRouter ids, anything missing from the
    // registry) as local and polluted the `calculateLocalSavings` report
    // with phantom savings. Mirrors the same fix already applied to
    // `calculateEmbeddingCost`. Callers running real local providers
    // (Ollama et al.) get the flag set explicitly via `logCost`'s
    // `params.isLocal ?? cost.isLocal` OR.
    return { inputCostUsd: 0, outputCostUsd: 0, totalCostUsd: 0, isLocal: false, unpriced: true };
  }

  if (model.tier === 'local') {
    return { inputCostUsd: 0, outputCostUsd: 0, totalCostUsd: 0, isLocal: true };
  }

  if (model.pricingUnknown) {
    logger.warn('Cost calculation: model has no price, treating as zero cost', {
      model: modelId,
    });
    return { inputCostUsd: 0, outputCostUsd: 0, totalCostUsd: 0, isLocal: false, unpriced: true };
  }

  // The cache counts are subsets of `inputTokens`, each billed at its own
  // rate. Clamped so a provider over-reporting one can't price more input
  // than there was.
  const readTokens = clampTokens(usage.cacheReadTokens, inputTokens);
  const writeTokens = clampTokens(usage.cacheWriteTokens, inputTokens - readTokens);
  const uncachedTokens = inputTokens - readTokens - writeTokens;
  const rates = cacheRates(model);
  const tier = usage.serviceTier ? SERVICE_TIER_MULTIPLIER[usage.serviceTier] : 1;
  const inputCostUsd =
    ((uncachedTokens * model.inputCostPerMillion +
      readTokens * rates.read +
      writeTokens * rates.write) /
      1_000_000) *
    tier;
  const outputCostUsd = (outputTokens / 1_000_000) * model.outputCostPerMillion * tier;
  return {
    inputCostUsd,
    outputCostUsd,
    totalCostUsd: inputCostUsd + outputCostUsd,
    isLocal: false,
  };
}

/**
 * What, beyond the token totals, changes a call's price: the parts of its
 * input billed at prompt-cache rates, the tier that served it, and the web
 * searches it ran. An `LlmUsage` fits.
 */
export type PricedUsage = Pick<
  LlmUsage,
  'cacheReadTokens' | 'cacheWriteTokens' | 'serviceTier' | 'webSearchRequests' | 'codeExecution'
>;

/**
 * OpenAI's processing tiers against the standard rate. Flex is half price
 * across the models that offer it. Priority runs 1.7–2× by model and the
 * registry carries no per-tier rates, so 2× — over, never under, the real
 * cost, which is the side a budget cap needs to err on.
 */
const SERVICE_TIER_MULTIPLIER: Record<NonNullable<LlmUsage['serviceTier']>, number> = {
  flex: 0.5,
  priority: 2,
};

/**
 * Anthropic's published cache multipliers, for a model whose pricing source
 * gave no cache rates: reads at 0.1× input, five-minute writes at 1.25×. A few
 * models read cheaper still (Opus 5.5 at 0.05×, Fable 5.1 at 0.025×), so for
 * them this overstates — the safe direction for a budget cap.
 */
const ANTHROPIC_CACHE_READ_MULTIPLIER = 0.1;
const ANTHROPIC_CACHE_WRITE_MULTIPLIER = 1.25;

/**
 * Per-million rates for cache reads and writes: the model's own when its
 * pricing source published them; Anthropic's multipliers for a Claude model
 * without; otherwise the full input rate. OpenAI's discount varies by model
 * (half to a tenth), so without a published rate a hit is priced as uncached
 * input: never under the real cost.
 */
function cacheRates(model: ModelInfo): { read: number; write: number } {
  const input = model.inputCostPerMillion;
  const anthropic = model.provider === 'anthropic';
  return {
    read:
      model.cacheReadCostPerMillion ??
      (anthropic ? input * ANTHROPIC_CACHE_READ_MULTIPLIER : input),
    write:
      model.cacheWriteCostPerMillion ??
      (anthropic ? input * ANTHROPIC_CACHE_WRITE_MULTIPLIER : input),
  };
}

function clampTokens(count: number | undefined, ceiling: number): number {
  if (count === undefined || !Number.isFinite(count) || count <= 0) return 0;
  return Math.min(count, Math.max(ceiling, 0));
}

/**
 * Persist an `AiCostLog` row. Returns the created row on success, or
 * `null` if the Prisma write failed (error is logged, not thrown, so
 * the caller can continue serving the user-facing response).
 *
 * Kept alive past the response (t-903): most callers write `void logCost(...)`,
 * and a cost row frozen part-way on a serverless host is spend the budget caps
 * and the costs dashboard never see. The write registers itself with
 * `keepRunningAfterResponse`.
 */
export function logCost(params: LogCostParams): Promise<AiCostLog | null> {
  const write = writeCostLog(params);
  keepRunningAfterResponse(write, 'Cost log write', { operation: params.operation });
  return write;
}

async function writeCostLog(params: LogCostParams): Promise<AiCostLog | null> {
  const isTranscription = params.operation === 'transcription';
  const isVision = params.operation === 'vision';
  const isEmbedding = params.operation === 'embedding';
  let cost: ComputedCost;
  if (isTranscription) {
    cost = calculateTranscriptionCost(params.durationMs ?? 0);
  } else if (isVision) {
    cost = calculateAttachmentCost(params.imageCount ?? 0, params.pdfCount ?? 0);
  } else if (isEmbedding) {
    cost = calculateEmbeddingCost(params.model, params.inputTokens);
  } else {
    cost = calculateCost(params.model, params.inputTokens, params.outputTokens, params);
  }
  const isLocal = params.isLocal ?? cost.isLocal;
  // A local call holds no key, so it is never on the org's own.
  const ownKey = !isLocal && params.ownKey === true;

  // Stamp operation-specific counters into metadata so analytics can
  // split "no usage reported" from "0-byte / 0-attachment clip".
  let metadata: Record<string, unknown> | undefined = params.metadata;
  if (isTranscription && params.durationMs !== undefined) {
    metadata = { ...(metadata ?? {}), durationMs: params.durationMs };
  }
  if (isVision) {
    metadata = {
      ...(metadata ?? {}),
      imageCount: params.imageCount ?? 0,
      pdfCount: params.pdfCount ?? 0,
    };
  }
  if (params.activity !== undefined) {
    if (ENTITLEMENT_KEY_PATTERN.test(params.activity)) {
      metadata = { ...(metadata ?? {}), activity: params.activity };
    } else {
      logger.warn('Cost log: activity is not a key, so it is left out', {
        activity: params.activity,
        operation: params.operation,
      });
    }
  }
  // A turn nobody could price is stored at $0 like a free one; this is what
  // tells them apart on the row (#813). A local turn is free, not unpriced.
  if (cost.unpriced && !isLocal) {
    metadata = { ...(metadata ?? {}), pricing: 'unknown' };
  }
  // The row's costs include the tier's multiplier; this says why they differ
  // from the model's list rate.
  if (params.serviceTier) {
    metadata = { ...(metadata ?? {}), serviceTier: params.serviceTier };
  }
  // The row's total includes what the searches cost; this says how many and
  // how much, since neither cost column holds it.
  if (cost.webSearchCostUsd !== undefined) {
    metadata = {
      ...(metadata ?? {}),
      webSearchRequests: params.webSearchRequests,
      webSearchCostUsd: cost.webSearchCostUsd,
    };
  }
  // Likewise the code runs: how many, the container seconds billed (the
  // measured runs, at least 5 minutes a container), and what they cost.
  if (cost.codeExecutionCostUsd !== undefined && params.codeExecution) {
    metadata = {
      ...(metadata ?? {}),
      codeExecutionRuns: params.codeExecution.runs,
      codeExecutionBilledSeconds: params.codeExecution.billedSeconds,
      codeExecutionCostUsd: cost.codeExecutionCostUsd,
    };
  }

  const data: Prisma.AiCostLogUncheckedCreateInput = {
    model: params.model,
    provider: params.provider,
    inputTokens: params.inputTokens,
    outputTokens: params.outputTokens,
    ...(params.cacheReadTokens ? { cacheReadTokens: params.cacheReadTokens } : {}),
    ...(params.cacheWriteTokens ? { cacheWriteTokens: params.cacheWriteTokens } : {}),
    inputCostUsd: cost.inputCostUsd,
    outputCostUsd: cost.outputCostUsd,
    totalCostUsd: cost.totalCostUsd,
    isLocal,
    ownKey,
    // §144 t-1235: whether this call can be charged, decided now and stored in
    // the same insert, so an exemption that ends (or charging turned on) later
    // never charges it, and a crash before the inline charge does not change
    // the answer (the sweep charges it within its day, as before).
    chargeable: chargeableAtCall(orgIdForCall()),
    operation: params.operation,
  };
  if (params.agentId !== undefined) data.agentId = params.agentId;
  if (params.conversationId !== undefined) data.conversationId = params.conversationId;
  if (params.workflowExecutionId !== undefined) {
    data.workflowExecutionId = params.workflowExecutionId;
  }
  // Truthiness, not `!== undefined`: `null` (a user-less context) and `''` (a
  // caller forwarding an unset id) must both land as SQL NULL rather than as
  // an empty-string FK, which would fail the constraint and — because this
  // function swallows write errors by design — discard the whole cost row.
  // That is exactly how #654's summary rows were being lost.
  if (params.userId) data.userId = params.userId;
  if (metadata !== undefined) {
    data.metadata = metadata as Prisma.InputJsonValue;
  }
  // Empty strings (returned by the no-op tracer) are normalised away — only
  // real span IDs from a registered tracer land in the column.
  if (params.traceId) data.traceId = params.traceId;
  if (params.spanId) data.spanId = params.spanId;

  try {
    const row = await prisma.aiCostLog.create({ data });
    touchAgentLastActive(params.agentId, row.createdAt);
    // So this process's spend caps see the row before their cached totals
    // expire. Not an own-key row: neither the org's nor the global cap counts it.
    if (!row.ownKey) noteSpend(row.orgId, row.totalCostUsd, row.createdAt);
    logger.debug('Cost logged', {
      agentId: params.agentId,
      model: params.model,
      totalCostUsd: cost.totalCostUsd,
      operation: params.operation,
    });
    // §144 t-1216: charge the row to the org's balance, as a second
    // transaction after the row is committed. Never throws, and does nothing
    // until the app chooses a way to charge: a failed charge is logged and
    // left to the sweep (`aiChargeSweep`), and never loses the cost row.
    await chargeCostRowQuietly(row);
    return row;
  } catch (err) {
    logger.error('Failed to persist AiCostLog row', {
      // All four foreign keys, because the commonest cause of this line is a
      // P2003 on one of them and the operator cannot tell which from the
      // Prisma message alone. Naming only agentId cost time on #599/#600/#654.
      agentId: params.agentId,
      conversationId: params.conversationId,
      workflowExecutionId: params.workflowExecutionId,
      userId: params.userId,
      model: params.model,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Aggregate an agent's costs over a date range into an `AgentCostSummary`
 * matching the shape already defined in `types/orchestration.ts`.
 *
 * Both `from` and `to` are **exclusive upper-bound** style: `from` is
 * inclusive (`>=`), `to` is exclusive (`<`). Pass a midnight boundary
 * for full-day coverage (e.g. `to: nextMidnight`), matching the pattern
 * used by `getCostBreakdown` in `cost-reports.ts`.
 */
export async function getAgentCosts(
  agentId: string,
  dateRange?: { from?: Date; to?: Date }
): Promise<AgentCostSummary> {
  const where = {
    agentId,
    ...(dateRange?.from || dateRange?.to
      ? {
          createdAt: {
            ...(dateRange.from ? { gte: dateRange.from } : {}),
            ...(dateRange.to ? { lt: dateRange.to } : {}),
          },
        }
      : {}),
  };

  const entries = await prisma.aiCostLog.findMany({ where, orderBy: { createdAt: 'desc' } });

  const summary: AgentCostSummary = {
    totalCostUsd: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    byProvider: {},
    byModel: {},
    byOperation: {},
    entries,
  };

  for (const row of entries) {
    summary.totalCostUsd += row.totalCostUsd;
    summary.totalInputTokens += row.inputTokens;
    summary.totalOutputTokens += row.outputTokens;
    summary.byProvider[row.provider] = (summary.byProvider[row.provider] ?? 0) + row.totalCostUsd;
    summary.byModel[row.model] = (summary.byModel[row.model] ?? 0) + row.totalCostUsd;
    summary.byOperation[row.operation] =
      (summary.byOperation[row.operation] ?? 0) + row.totalCostUsd;
  }

  return summary;
}

/**
 * Report whether an agent is within its monthly budget.
 *
 * "Month" is the current calendar month in UTC, for the agent's and the
 * global cap; the org's cap counts over the org's budget window, which is the
 * month unless the app registers one (t-1150). Three caps apply, and the
 * agent is within budget only when it is within all three:
 *
 * - the agent's own `monthlyBudgetUsd` (none when unset), on all of the
 *   agent's spend, its calls on the org's own key included — surfaced as
 *   `agentCapExceeded: true`;
 * - its org's `Org.settings.quotas.monthlyBudgetUsd` (none when unset), on the
 *   org's combined spend on the platform's keys — surfaced as
 *   `orgCapExceeded: true`;
 * - the singleton `AiOrchestrationSettings.globalMonthlyBudgetUsd`, on every
 *   org's combined spend on the platform's keys — surfaced as
 *   `globalCapExceeded: true`.
 *
 * The flags let the chat handler say which cap was hit, and let a turn on the
 * org's own key go ahead with only the org's or the global cap reached, since
 * neither holds it (§137). A failure reading the
 * org or global cap is logged and that cap skipped, so it never takes the
 * per-agent check down.
 *
 * Only chat calls this. The org and global caps are also enforced on every
 * paid vendor call by the provider manager's gate (`assertWithinSpendCaps` in
 * `spend-caps.ts`), which is what holds workflows, evaluations and every other
 * caller to them; chat checks first so the user is told which cap stopped the
 * turn. Their month-to-date totals are cached for a few seconds there, which
 * bounds how far another process's spend can carry a cap past its limit.
 *
 * Callers hold `withAgentBudgetLock`, which is keyed by agent: two agents in
 * one org can both pass the org check at once and each overrun the org cap by
 * up to one turn. The global cap has the same bound.
 */
export async function checkBudget(agentId: string): Promise<BudgetStatus> {
  const agent = await prisma.aiAgent.findUnique({
    where: { id: agentId },
    select: { monthlyBudgetUsd: true, orgId: true },
  });
  if (!agent) {
    throw new Error(`Agent ${agentId} not found`);
  }

  // Three independent reads. The org and global ones never reject: a cap that
  // cannot be read is logged and skipped, so it never takes the per-agent
  // check down.
  const [aggregate, global, org] = await Promise.all([
    prisma.aiCostLog.aggregate({
      where: { agentId, createdAt: { gte: utcMonthStart() } },
      _sum: { totalCostUsd: true },
    }),
    globalCapStateOrSkip({ agentId }),
    orgCapStateOrSkip(agent.orgId ?? null, { agentId }),
  ]);
  const spent = aggregate._sum.totalCostUsd ?? 0;
  const globalCapExceeded = global?.exceeded ?? false;
  const orgCapExceeded = org?.exceeded ?? false;

  const limit = agent.monthlyBudgetUsd ?? null;
  const withinAgentBudget = limit === null || spent < limit;
  return {
    withinBudget: withinAgentBudget && !orgCapExceeded && !globalCapExceeded,
    spent,
    limit,
    remaining: limit === null ? null : limit - spent,
    ...(!withinAgentBudget ? { agentCapExceeded: true } : {}),
    ...(globalCapExceeded ? { globalCapExceeded: true } : {}),
    ...(org ? { org: { limit: org.limit, spent: org.spent } } : {}),
    ...(orgCapExceeded ? { orgCapExceeded: true } : {}),
  };
}

// ----------------------------------------------------------------------------
// calculateLocalSavings
// ----------------------------------------------------------------------------

interface LocalRow {
  model: string;
  inputTokens: number;
  outputTokens: number;
}

function findCheapestNonLocalInTier(tier: ModelInfo['tier']): ModelInfo | null {
  const candidates = getAvailableModels()
    .filter((m) => m.tier === tier && m.tier !== 'local')
    .filter((m) => m.inputCostPerMillion > 0 || m.outputCostPerMillion > 0)
    .sort((a, b) => a.inputCostPerMillion - b.inputCostPerMillion);
  return candidates[0] ?? null;
}

/**
 * Hypothetical-cost savings from local models.
 *
 * For every `AiCostLog` row with `isLocal = true` in the window, price
 * the same token counts against the cheapest non-local model in the
 * same tier — the savings are (what-you-would-have-paid − 0). Local
 * rows always have local model ids, so there is never a direct
 * non-local equivalent to price against; `methodology` is therefore
 * always `'tier_fallback'`. The field is retained so future modes can
 * be added without a response-shape change.
 *
 * This helper never throws — on any unexpected error it logs and returns
 * a zero-savings result so the cost summary can still render.
 */
export async function calculateLocalSavings(opts: {
  dateFrom: Date;
  dateTo: Date;
}): Promise<LocalSavingsResult> {
  const { dateFrom, dateTo } = opts;
  const base: LocalSavingsResult = {
    usd: 0,
    methodology: 'tier_fallback',
    sampleSize: 0,
    dateFrom: dateFrom.toISOString(),
    dateTo: dateTo.toISOString(),
  };

  let rows: LocalRow[];
  try {
    rows = await prisma.aiCostLog.findMany({
      where: { isLocal: true, createdAt: { gte: dateFrom, lt: dateTo } },
      select: { model: true, inputTokens: true, outputTokens: true },
    });
  } catch (err) {
    logger.warn('calculateLocalSavings: query failed, returning zero savings', {
      error: err instanceof Error ? err.message : String(err),
    });
    return base;
  }

  if (rows.length === 0) return base;

  let totalUsd = 0;
  let contributing = 0;

  for (const row of rows) {
    const localModel = getModel(row.model);
    // Local rows have no direct non-local equivalent — walk up through
    // the reported tier (or `budget` as a default), falling back to
    // `mid` if neither yields a hosted reference.
    const tier = localModel?.tier ?? 'budget';
    const ref =
      findCheapestNonLocalInTier(tier === 'local' ? 'budget' : tier) ??
      findCheapestNonLocalInTier('budget') ??
      findCheapestNonLocalInTier('mid');

    if (!ref) continue;

    const rowSavings =
      (row.inputTokens * ref.inputCostPerMillion + row.outputTokens * ref.outputCostPerMillion) /
      1_000_000;
    totalUsd += rowSavings;
    contributing += 1;
  }

  return {
    usd: totalUsd,
    methodology: 'tier_fallback',
    sampleSize: contributing,
    dateFrom: dateFrom.toISOString(),
    dateTo: dateTo.toISOString(),
  };
}
