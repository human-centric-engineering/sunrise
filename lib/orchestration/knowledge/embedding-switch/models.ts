/**
 * Which model is in use, which models a switch may go to, and the refusals
 * for the rest (§132 t-1252).
 *
 * A switch goes to an active embedding model (`AiProviderModel` with the
 * `embedding` capability and a width) whose provider is active, that is not
 * the model in use, and whose width has a search index on both vector tables
 * (`isEmbeddingWidthSupported`, the catalog read t-1251 built). Each refusal
 * has its own code and words, so the screen can say which.
 */

import { prisma } from '@/lib/db/client';
import {
  EmbeddingWidthNotIndexedError,
  isEmbeddingWidthSupported,
} from '@/lib/orchestration/knowledge/embedding-dimensions';
import {
  EmbeddingSwitchError,
  type EmbeddingModelRef,
  type EmbeddingSwitchCandidate,
} from '@/lib/orchestration/knowledge/embedding-switch/types';
import { runAsSystem } from '@/lib/tenancy/context';

/** The model in use, and the `AiProviderModel` row behind it when one is picked. */
export interface CurrentEmbeddingModel extends EmbeddingModelRef {
  /** The picked row's id, or null when no model is picked and this is read off the stored vectors. */
  providerModelId: string | null;
}

/** A model a switch can go to: the row, with what the switch records. */
export interface EmbeddingSwitchTarget extends EmbeddingModelRef {
  /** `AiProviderModel.id`: the row the cut-over makes the active model. */
  providerModelId: string;
  /** Whether the provider is local: its calls cost nothing. */
  isLocal: boolean;
}

interface ModelRow {
  id: string;
  modelId: string;
  providerSlug: string;
  dimensions: number | null;
  capabilities: string[];
  isActive: boolean;
}

const MODEL_SELECT = {
  id: true,
  modelId: true,
  providerSlug: true,
  dimensions: true,
  capabilities: true,
  isActive: true,
} as const;

function isEmbeddingRow(row: ModelRow): row is ModelRow & { dimensions: number } {
  return (
    row.isActive &&
    row.capabilities.includes('embedding') &&
    row.dimensions !== null &&
    row.dimensions > 0
  );
}

/**
 * The model the install embeds with now.
 *
 * The picked model (`activeEmbeddingModelId`) when it is an active embedding
 * row. With none picked, the fallback chain's model is whatever it chose, and
 * the stored vectors say what that was: the model most chunks record, or with
 * no chunk embedded, most message vectors. Then `provider` is the provider
 * TYPE those rows record (`openai-compatible`), not a slug: no row was picked
 * to name one. Null when nothing answers (nothing picked, nothing embedded).
 */
export async function currentEmbeddingModel(): Promise<CurrentEmbeddingModel | null> {
  const settings = await prisma.aiOrchestrationSettings.findUnique({
    where: { slug: 'global' },
    select: { activeEmbeddingModelId: true },
  });
  const pickedId = settings?.activeEmbeddingModelId ?? null;
  if (pickedId) {
    const row = await prisma.aiProviderModel.findUnique({
      where: { id: pickedId },
      select: MODEL_SELECT,
    });
    if (row && isEmbeddingRow(row)) {
      return {
        modelId: row.modelId,
        provider: row.providerSlug,
        dimensions: row.dimensions,
        providerModelId: row.id,
      };
    }
  }

  // Every org's chunks: the model in use is the install's, not one org's.
  const groups = await runAsSystem('embedding switch: which model the stored vectors record', () =>
    prisma.aiKnowledgeChunk.groupBy({
      by: ['embeddingModel', 'embeddingProvider', 'embeddingDimension'],
      where: { embeddingModel: { not: null }, embeddingDimension: { not: null } },
      _count: { _all: true },
      orderBy: { _count: { embeddingModel: 'desc' } },
      take: 1,
    })
  );
  // With no chunk embedded, the messages say: an install whose only vectors
  // are its conversations still has a model in use to switch from.
  const top =
    groups[0] ??
    (
      await runAsSystem('embedding switch: which model the stored message vectors record', () =>
        prisma.aiMessageEmbedding.groupBy({
          by: ['embeddingModel', 'embeddingProvider', 'embeddingDimension'],
          _count: { _all: true },
          orderBy: { _count: { embeddingModel: 'desc' } },
          take: 1,
        })
      )
    )[0];
  if (!top?.embeddingModel || !top.embeddingDimension) return null;
  return {
    modelId: top.embeddingModel,
    provider: top.embeddingProvider ?? 'unknown',
    dimensions: top.embeddingDimension,
    providerModelId: null,
  };
}

/** Whether `row` makes the same vectors as the model in use: the same model id at the same width. */
function isInUse(
  current: CurrentEmbeddingModel | null,
  row: { id: string; modelId: string; dimensions: number }
): boolean {
  if (!current) return false;
  if (current.providerModelId === row.id) return true;
  return current.modelId === row.modelId && current.dimensions === row.dimensions;
}

function widthRefusal(modelId: string, width: number): string {
  return new EmbeddingWidthNotIndexedError(modelId, width).message.replace(
    /^Search refused: /,
    'Cannot switch to it: '
  );
}

/** The slugs of the active providers, for the candidates' "is its provider active" test. */
async function activeProviderSlugs(): Promise<Map<string, boolean>> {
  const providers = await prisma.aiProviderConfig.findMany({
    where: { isActive: true },
    select: { slug: true, isLocal: true },
  });
  return new Map(providers.map((p) => [p.slug, p.isLocal]));
}

/**
 * Every active embedding model, and whether a switch can go to it. One read of
 * the models, one of the providers, and one catalog read per distinct width.
 */
export async function listSwitchCandidates(
  current: CurrentEmbeddingModel | null
): Promise<EmbeddingSwitchCandidate[]> {
  const [rows, providers] = await Promise.all([
    prisma.aiProviderModel.findMany({
      where: { isActive: true, capabilities: { has: 'embedding' } },
      select: MODEL_SELECT,
      orderBy: [{ providerSlug: 'asc' }, { modelId: 'asc' }],
    }),
    activeProviderSlugs(),
  ]);
  const embeddingRows = rows.filter(isEmbeddingRow);
  const widths = [...new Set(embeddingRows.map((r) => r.dimensions))];
  const supported = new Map(
    await Promise.all(widths.map(async (w) => [w, await isEmbeddingWidthSupported(w)] as const))
  );

  return embeddingRows.map((row) => {
    let whyNot: string | null = null;
    if (isInUse(current, row)) whyNot = 'This is the model in use.';
    else if (!providers.has(row.providerSlug)) {
      whyNot = `Its provider "${row.providerSlug}" is not an active provider.`;
    } else if (!supported.get(row.dimensions)) whyNot = widthRefusal(row.modelId, row.dimensions);
    return {
      modelId: row.modelId,
      provider: row.providerSlug,
      dimensions: row.dimensions,
      selectable: whyNot === null,
      whyNot,
    };
  });
}

/**
 * The model a switch would go to, or the refusal that says why it cannot:
 * not an active embedding model (or its provider is not active), more than one
 * provider offers it and none was named, it is the model in use, or no index
 * serves its width. In that order, so each refusal is the first that applies.
 */
export async function resolveSwitchTarget(
  request: { modelId: string; provider?: string },
  current: CurrentEmbeddingModel | null
): Promise<EmbeddingSwitchTarget> {
  const rows = await prisma.aiProviderModel.findMany({
    where: {
      modelId: request.modelId,
      ...(request.provider ? { providerSlug: request.provider } : {}),
    },
    select: MODEL_SELECT,
  });
  const embeddingRows = rows.filter(isEmbeddingRow);
  // A row whose provider is not active cannot be called, so it neither makes
  // the id ambiguous nor counts as the model; if every row is such, the
  // refusal below names the provider.
  const providers = embeddingRows.length > 1 ? await activeProviderSlugs() : null;
  const callable = providers
    ? embeddingRows.filter((r) => providers.has(r.providerSlug))
    : embeddingRows;
  const usable = callable.length > 0 ? callable : embeddingRows.slice(0, 1);
  if (embeddingRows.length === 0) {
    throw new EmbeddingSwitchError(
      'MODEL_NOT_ACTIVE',
      `"${request.modelId}" is not an active embedding model. Pick a model that is active, ` +
        'has the embedding capability and records its dimensions (Orchestration → Models).',
      { modelId: request.modelId }
    );
  }
  if (usable.length > 1) {
    throw new EmbeddingSwitchError(
      'MODEL_AMBIGUOUS',
      `More than one provider offers "${request.modelId}" (${usable
        .map((r) => r.providerSlug)
        .join(', ')}). Name the provider to switch to.`,
      { modelId: request.modelId, providers: usable.map((r) => r.providerSlug) }
    );
  }
  const [row] = usable;

  const provider = await prisma.aiProviderConfig.findFirst({
    where: { slug: row.providerSlug, isActive: true },
    select: { isLocal: true },
  });
  if (!provider) {
    throw new EmbeddingSwitchError(
      'MODEL_NOT_ACTIVE',
      `"${row.modelId}" is not an active embedding model: its provider "${row.providerSlug}" ` +
        'is not an active provider. Activate the provider first.',
      { modelId: row.modelId, provider: row.providerSlug }
    );
  }

  if (isInUse(current, row)) {
    throw new EmbeddingSwitchError(
      'MODEL_IN_USE',
      `"${row.modelId}" is the model in use. A switch goes to another model.`,
      { modelId: row.modelId }
    );
  }

  if (!(await isEmbeddingWidthSupported(row.dimensions))) {
    throw new EmbeddingSwitchError(
      'EMBEDDING_WIDTH_NOT_INDEXED',
      widthRefusal(row.modelId, row.dimensions),
      { modelId: row.modelId, dimensions: row.dimensions }
    );
  }

  return {
    modelId: row.modelId,
    provider: row.providerSlug,
    dimensions: row.dimensions,
    providerModelId: row.id,
    isLocal: provider.isLocal,
  };
}
