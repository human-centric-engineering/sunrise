/**
 * Start and cancel a switch of the install's embedding model (§132 t-1252,
 * "Core: the switch": Start and Cancel).
 *
 * **Start** records who, from which model, to which, and the estimate, and
 * one progress row per org that holds chunks (the documents of no org are a
 * row of their own). It is refused while a switch is running, for a model
 * that is not an active embedding model, for the model in use, and for a
 * width no index serves. One at a time is held by a transaction-scoped
 * advisory lock around the check and the insert, so two admins pressing
 * Start together get one switch and one 409.
 *
 * **Cancel** is allowed before the cut-over only (`embedding` or `ready`). It
 * removes every side vector; search never read them. The progress rows and
 * failures stay, as the record of what was spent.
 *
 * Both write every org's rows, so they run under the audited system scope.
 * The routes call them from the install org only.
 */

import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import {
  countChunksToReembed,
  priceReembedding,
} from '@/lib/orchestration/knowledge/embedding-switch/estimate';
import {
  currentEmbeddingModel,
  resolveSwitchTarget,
} from '@/lib/orchestration/knowledge/embedding-switch/models';
import { readEmbeddingSwitchRun } from '@/lib/orchestration/knowledge/embedding-switch/read';
import {
  EmbeddingSwitchError,
  REEMBEDDING_STATES,
  RUNNING_STATES,
  type EmbeddingSwitchRun,
} from '@/lib/orchestration/knowledge/embedding-switch/types';
import { noteMaintenanceWork } from '@/lib/orchestration/maintenance/idle-gate';
import { runAsSystem } from '@/lib/tenancy/context';

/**
 * The advisory lock key that holds the install to one start at a time. A
 * constant: there is one switch per install. Transaction-scoped, so it is
 * released with the transaction whatever happens, and safe on a pooled
 * connection.
 */
const START_LOCK_KEY = 1_320_252;

function runningRefusal(id: string, state: string): EmbeddingSwitchError {
  return new EmbeddingSwitchError(
    'SWITCH_RUNNING',
    `A switch of the embedding model is already ${state === 'switching' ? 'switching' : 'running'}. ` +
      'Cancel it, or wait for it to finish, before starting another.',
    { switchId: id, state }
  );
}

/** How long a start may take to count every org's chunks and seed their rows. */
const START_TIMEOUT_MS = 120_000;

/** Each org's chunks and documents, the no-org group under `null`, through the start's transaction. */
async function chunksByOrg(
  tx: Pick<typeof prisma, '$queryRaw'>
): Promise<Array<{ orgId: string | null; chunks: number; documents: number }>> {
  return tx.$queryRaw<Array<{ orgId: string | null; chunks: number; documents: number }>>`
    SELECT "orgId", count(*)::int AS chunks, count(DISTINCT "documentId")::int AS documents
      FROM ai_knowledge_chunk
     GROUP BY "orgId"
  `;
}

/**
 * `POST .../embeddings/switch`: start a switch to `modelId` (on `provider`,
 * when more than one offers it). Answers the new `Run`.
 */
export async function startEmbeddingSwitch(
  request: { modelId: string; provider?: string },
  actor: { userId: string | null }
): Promise<EmbeddingSwitchRun> {
  const running = await prisma.aiEmbeddingSwitch.findFirst({
    where: { state: { in: [...RUNNING_STATES] } },
    select: { id: true, state: true },
  });
  if (running) throw runningRefusal(running.id, running.state);

  const current = await currentEmbeddingModel();
  if (!current) {
    throw new EmbeddingSwitchError(
      'NO_CURRENT_MODEL',
      'Nothing is embedded yet and no embedding model is picked, so there is nothing to switch ' +
        'from. Pick the model in Orchestration → Settings instead.'
    );
  }
  const target = await resolveSwitchTarget(request, current);
  const counted = await countChunksToReembed();
  const priced = await priceReembedding(target, counted.characters);

  const switchId = await runAsSystem('embedding switch: start, with every org’s progress', () =>
    prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${START_LOCK_KEY}::bigint)`;
        const raced = await tx.aiEmbeddingSwitch.findFirst({
          where: { state: { in: [...RUNNING_STATES] } },
          select: { id: true, state: true },
        });
        if (raced) throw runningRefusal(raced.id, raced.state);

        const run = await tx.aiEmbeddingSwitch.create({
          data: {
            fromModelId: current.modelId,
            fromProvider: current.provider,
            fromDimensions: current.dimensions,
            toModelId: target.modelId,
            toProvider: target.provider,
            toDimensions: target.dimensions,
            toProviderModelId: target.providerModelId,
            estimatedChunks: counted.chunks,
            estimatedOrgs: counted.orgs,
            estimatedCostUsd: priced.estimatedCostUsd,
            local: priced.local,
            startedById: actor.userId,
          },
          select: { id: true },
        });
        const orgs = await chunksByOrg(tx);
        if (orgs.length > 0) {
          await tx.aiEmbeddingSwitchOrg.createMany({
            data: orgs.map((org) => ({
              switchId: run.id,
              orgId: org.orgId,
              chunksTotal: org.chunks,
              documentsTotal: org.documents,
            })),
          });
        }
        return run.id;
      },
      { timeout: START_TIMEOUT_MS }
    )
  );
  // The job embeds from its next tick, which an idle install may be skipping
  // for up to half an hour (t-1281). As soon as the start is committed, so an
  // error below still leaves the job awake.
  noteMaintenanceWork('embedding-switch-started');

  logger.info('Embedding switch started', {
    switchId,
    fromModelId: current.modelId,
    toModelId: target.modelId,
    chunks: counted.chunks,
    orgs: counted.orgs,
  });
  const run = await readEmbeddingSwitchRun(switchId);
  if (!run) throw new Error(`The embedding switch ${switchId} was not found after its start`);
  return run;
}

/**
 * `POST .../embeddings/switch/cancel`: cancel the running switch before its
 * cut-over, and remove every side vector it wrote. Refused when none is
 * running (404), and when the latest switch is already switching or done (409).
 */
export async function cancelEmbeddingSwitch(): Promise<EmbeddingSwitchRun> {
  const switchId = await runAsSystem(
    'embedding switch: cancel, removing every org’s side vectors',
    async () => {
      const latest = await prisma.aiEmbeddingSwitch.findFirst({
        orderBy: { startedAt: 'desc' },
        select: { id: true, state: true },
      });
      if (latest?.state === 'cancelled') {
        // A cancel whose delete failed after the state committed: asking
        // again finishes it. With nothing left, there is nothing to cancel.
        const left = await prisma.aiKnowledgeChunkSwitchVector.deleteMany({
          where: { switchId: latest.id },
        });
        if (left.count > 0) return latest.id;
      }
      if (!latest || latest.state === 'cancelled') {
        throw new EmbeddingSwitchError(
          'SWITCH_NOT_FOUND',
          'No switch of the embedding model is running.'
        );
      }
      if (!REEMBEDDING_STATES.some((s) => s === latest.state)) {
        throw new EmbeddingSwitchError(
          'SWITCH_NOT_CANCELLABLE',
          latest.state === 'done'
            ? 'The switch is done: search already uses the new model. Cancel exists only before the switch.'
            : 'The switch is moving the new vectors across and can no longer be cancelled.',
          { switchId: latest.id, state: latest.state }
        );
      }

      // The row lock this update takes waits for a re-embedding write in
      // flight (it holds the row FOR SHARE) to commit, so every vector stored
      // before the cancel is there for the delete below, and a write after it
      // sees `cancelled` and stores nothing. The delete is a statement of its
      // own, after the cancel commits: a large store's delete holds no lock on
      // the switch and has no transaction timeout to fail on.
      const cancelled = await prisma.aiEmbeddingSwitch.updateMany({
        where: { id: latest.id, state: { in: [...REEMBEDDING_STATES] } },
        data: { state: 'cancelled', cancelledAt: new Date(), leaseUntil: null },
      });
      if (cancelled.count === 0) {
        throw new EmbeddingSwitchError(
          'SWITCH_NOT_CANCELLABLE',
          'The switch moved on while it was being cancelled; read it again.',
          { switchId: latest.id }
        );
      }
      await prisma.aiKnowledgeChunkSwitchVector.deleteMany({ where: { switchId: latest.id } });
      return latest.id;
    }
  );

  logger.info('Embedding switch cancelled', { switchId });
  const run = await readEmbeddingSwitchRun(switchId);
  if (!run) throw new Error(`The embedding switch ${switchId} was not found after its cancel`);
  return run;
}
