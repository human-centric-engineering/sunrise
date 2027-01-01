/**
 * The cut-over: search moves to the switch's new model, org by org (§132
 * t-1253, "Core: the switch": Switch and After).
 *
 * `POST .../switch/cutover { acceptUnfinished }` takes a `ready` switch to
 * `switching`, which stops the re-embedding job (it renews its lease and writes
 * only in `embedding`/`ready`, and its writes check the state under a share
 * lock, so this update waits for one in flight). Then, one group at a time,
 * each in ONE transaction:
 *
 *   1. every chunk with a side vector takes it: `embedding`, `embeddingModel`,
 *      `embeddingProvider`, `embeddingDimension` and `embeddedAt` in one
 *      statement (the chunk's CHECK holds the width to the vector);
 *   2. every other chunk of the group loses its vector, its model, provider,
 *      width and time: no row of the old model, or of no recorded model, is
 *      left;
 *   3. each document left with a chunk and no vector is recorded as a failure
 *      of the switch (`ai_embedding_switch_failure`; one already failed keeps
 *      its reason), so the job embeds it with the new model after the switch
 *      and the `Run` lists it until then;
 *   4. the group's side vectors are deleted;
 *   5. the group's progress row is marked `switched` (made if it had none).
 *
 * Step 5 commits with the move, so "which model for this org"
 * (`model-for-org.ts`) answers the new model exactly when the org's vectors are
 * the new model's: a search in another transaction sees the org before the move
 * or after it, never part of it. The same mark makes the move once only: a
 * cut-over stopped between groups and run again skips every group marked.
 *
 * **The groups.** Each org that holds chunks, side vectors or a progress row,
 * suspended orgs included (their vectors must not stay the old model's), oldest
 * first, each as itself (`runAsOrg`). Then the install org together with the
 * documents of no org, under the system scope: at `single` a search reads both,
 * so moving them apart would leave a window where one of them was missed.
 *
 * **Then**, in one transaction: any chunk holding a vector of another model
 * (written by an upload while the switch ran, embedded with the model then in
 * use) loses it and its document is recorded as in step 3; the install's
 * `activeEmbeddingModelId` becomes the new model's row; the switch is `done`.
 * From then on every search embeds with the new model, as the embedder's
 * explicit pick.
 *
 * **One runner.** The cut-over holds the switch's lease (`leaseUntil`,
 * {@link CUTOVER_LEASE_MS}), renewed before each group and checked inside each
 * group's transaction. A second request while it is held answers 409
 * `CUTOVER_IN_PROGRESS`. A cut-over that stopped (the request was killed, the
 * process restarted, a move failed) is resumed by asking again once its lease
 * has lapsed, or by the `embeddingSwitch` job, which resumes one whose lease
 * has lapsed ({@link resumeStalledCutover}). It makes no embed call.
 */

import { Prisma } from '@prisma/client';

import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { readEmbeddingSwitchRun } from '@/lib/orchestration/knowledge/embedding-switch/read';
import {
  EmbeddingSwitchError,
  ORG_SWITCHED_STATE,
  type EmbeddingSwitchRun,
} from '@/lib/orchestration/knowledge/embedding-switch/types';
import { noteMaintenanceWork } from '@/lib/orchestration/maintenance/idle-gate';
import {
  getOrchestrationSettings,
  invalidateOrchestrationSettingsCache,
} from '@/lib/orchestration/settings';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { runAsOrg, runAsSystem } from '@/lib/tenancy/context';

/** How long one cut-over holds the switch before another runner may resume it. */
export const CUTOVER_LEASE_MS = 5 * 60 * 1000;

/** One group's move may take this long: under the lease, so the lease outlives it. */
const MOVE_TIMEOUT_MS = 4 * 60 * 1000;

/** The reason a document left with no vector at the move is recorded under. */
export const NOT_REEMBEDDED_REASON =
  'Not re-embedded before the switch: it is out of search until the maintenance job embeds it with the new model.';

/** A group the cut-over moves: one org, or the install org with the documents of no org. */
export interface CutoverGroup {
  /** The org; {@link INSTALL_ORG_ID} for the install org's group, which also holds the documents of no org. */
  orgId: string;
  withNoOrg: boolean;
}

/** What a test or a smoke may replace. */
export interface CutoverOptions {
  /**
   * Called after each group's move commits, before the next. A smoke searches
   * between two orgs' moves here, and stops the cut-over by throwing.
   */
  afterGroup?: (group: CutoverGroup, moved: boolean) => Promise<void>;
}

/** What one cut-over (or its resumption) did. */
export interface CutoverOutcome {
  switchId: string;
  /** Groups moved by this call; a group moved by an earlier call is not counted. */
  groupsMoved: number;
  /** The switch reached `done` in this call. */
  done: boolean;
}

interface SwitchRow {
  id: string;
  state: string;
  toModelId: string;
  toDimensions: number;
  toProviderModelId: string;
  leaseUntil: Date | null;
}

const SWITCH_SELECT = {
  id: true,
  state: true,
  toModelId: true,
  toDimensions: true,
  toProviderModelId: true,
  leaseUntil: true,
} as const;

/** The lease this call holds: renewed before each group; lost when another runner took over. */
interface Lease {
  until: Date;
  lost: boolean;
}

/** Documents still unfinished for a switch, and how many of them are recorded as failed. */
export interface UnfinishedDocuments {
  /** Documents with at least one chunk that has no side vector, in every org. */
  documents: number;
  /** Documents recorded as failed (`ai_embedding_switch_failure`). */
  failed: number;
}

/**
 * Read now, not off the progress rows: a progress row is refreshed once a job
 * run, a suspended org's never, and `ready` is not undone when an upload adds
 * chunks. Every org's documents, so under the system scope.
 */
export async function countUnfinishedDocuments(switchId: string): Promise<UnfinishedDocuments> {
  return runAsSystem('embedding switch: count every org’s unfinished documents', async () => {
    const [documents, failed] = await Promise.all([
      prisma.aiKnowledgeDocument.count({
        where: { chunks: { some: { switchVectors: { none: { switchId } } } } },
      }),
      prisma.aiEmbeddingSwitchFailure.count({ where: { switchId } }),
    ]);
    return { documents, failed };
  });
}

/**
 * `POST .../switch/cutover`: move search to the switch's new model.
 *
 * - 404 `SWITCH_NOT_FOUND`: no switch was started, or the latest was cancelled.
 * - 409 `SWITCH_NOT_READY`: the latest switch is still `embedding`, or `done`.
 * - 409 `CUTOVER_IN_PROGRESS`: a cut-over holds the switch now.
 * - 422 `MODEL_NOT_ACTIVE`: the new model can no longer embed (its row or
 *   provider deactivated since the start); nothing changes.
 * - 422 `DOCUMENTS_UNFINISHED`: documents have chunks with no new vector and
 *   `acceptUnfinished` is not true; nothing changes. `details` carries
 *   `unfinishedDocuments` and `failedDocuments`.
 *
 * A `switching` switch whose lease has lapsed is resumed (its unfinished check
 * was passed when it started). Answers the `Run`, `done`.
 */
export async function cutOverEmbeddingSwitch(
  request: { acceptUnfinished: boolean },
  options: CutoverOptions = {}
): Promise<EmbeddingSwitchRun> {
  const { run, lease } = await takeForCutover(request.acceptUnfinished);
  let outcome: CutoverOutcome;
  try {
    outcome = await moveEveryGroup(run, lease, options);
  } finally {
    // Either way the job has work, and an idle install may be skipping its
    // ticks (t-1281): documents left with no vector are out of search until it
    // embeds them, and a move that threw is finished by it, once the lease is
    // released or lapses.
    noteMaintenanceWork('embedding-switch-cutover');
  }
  // Stopped because another runner took the switch over (this call's lease
  // lapsed): the switch is still moving, and that runner finishes it.
  if (!outcome.done) {
    throw new EmbeddingSwitchError(
      'CUTOVER_IN_PROGRESS',
      'The switch is still moving search to the new model; another runner is finishing it.',
      { switchId: run.id }
    );
  }
  const answer = await readEmbeddingSwitchRun(run.id);
  if (!answer) throw new Error(`The embedding switch ${run.id} was not found after its cut-over`);
  return answer;
}

async function takeForCutover(
  acceptUnfinished: boolean
): Promise<{ run: SwitchRow; lease: Lease }> {
  const latest = await runAsSystem('embedding switch: read the switch to cut over', () =>
    prisma.aiEmbeddingSwitch.findFirst({ orderBy: { startedAt: 'desc' }, select: SWITCH_SELECT })
  );
  if (!latest || latest.state === 'cancelled') {
    throw new EmbeddingSwitchError(
      'SWITCH_NOT_FOUND',
      'No switch of the embedding model is running.'
    );
  }
  const now = new Date();
  const lease: Lease = { until: new Date(now.getTime() + CUTOVER_LEASE_MS), lost: false };

  if (latest.state === 'switching') {
    const taken = await takeLapsedLease(latest.id, lease, now);
    if (!taken) {
      throw new EmbeddingSwitchError(
        'CUTOVER_IN_PROGRESS',
        'The switch is already moving search to the new model. Wait for it to finish.',
        { switchId: latest.id }
      );
    }
    logger.info('embedding switch: resuming a cut-over that stopped', { switchId: latest.id });
    return { run: latest, lease };
  }

  if (latest.state !== 'ready') {
    throw new EmbeddingSwitchError(
      'SWITCH_NOT_READY',
      latest.state === 'done'
        ? 'The switch is done: search already uses the new model.'
        : 'The switch is not ready: documents are still being re-embedded with the new model.',
      { switchId: latest.id, state: latest.state }
    );
  }

  await assertTargetCanEmbed(latest);
  const unfinished = await countUnfinishedDocuments(latest.id);
  if (unfinished.documents > 0 && !acceptUnfinished) {
    throw new EmbeddingSwitchError(
      'DOCUMENTS_UNFINISHED',
      `${unfinished.documents} document(s) have not been re-embedded with the new model. ` +
        'Switching now takes them out of search until they are; nothing is deleted. ' +
        'Send acceptUnfinished: true to switch anyway.',
      {
        switchId: latest.id,
        unfinishedDocuments: unfinished.documents,
        failedDocuments: unfinished.failed,
      }
    );
  }

  // The row lock this update takes waits for a re-embedding write in flight
  // (it holds the row FOR SHARE); a write after it sees `switching` and stores
  // nothing. The job's own lease is overwritten: it renews only while the
  // switch is re-embedding, so it stops before its next call.
  const taken = await runAsSystem('embedding switch: take the switch for its cut-over', () =>
    prisma.aiEmbeddingSwitch.updateMany({
      where: { id: latest.id, state: 'ready' },
      data: { state: 'switching', leaseUntil: lease.until },
    })
  );
  if (taken.count === 0) {
    throw new EmbeddingSwitchError(
      'SWITCH_NOT_READY',
      'The switch moved on while the cut-over was starting; read it again.',
      { switchId: latest.id }
    );
  }
  logger.info('embedding switch: cut-over started', {
    switchId: latest.id,
    unfinishedDocuments: unfinished.documents,
    acceptUnfinished,
  });
  return { run: { ...latest, state: 'switching' }, lease };
}

/**
 * Refuse a cut-over to a model that can no longer embed a query: its row
 * deactivated, or its provider gone or without a base URL since the switch
 * started. After the cut-over every search embeds with it, and the old vectors
 * are gone, so this is asked before anything moves. 422 `MODEL_NOT_ACTIVE`.
 */
async function assertTargetCanEmbed(run: SwitchRow): Promise<void> {
  const row = await prisma.aiProviderModel.findUnique({
    where: { id: run.toProviderModelId },
    select: { isActive: true, capabilities: true, dimensions: true, providerSlug: true },
  });
  const provider = row
    ? await prisma.aiProviderConfig.findFirst({
        where: { slug: row.providerSlug, isActive: true },
        select: { baseUrl: true, providerType: true },
      })
    : null;
  const usable =
    !!row &&
    row.isActive &&
    row.capabilities.includes('embedding') &&
    row.dimensions === run.toDimensions &&
    !!provider &&
    (!!provider.baseUrl || provider.providerType === 'voyage');
  if (!usable) {
    throw new EmbeddingSwitchError(
      'MODEL_NOT_ACTIVE',
      `"${run.toModelId}" can no longer embed: its model or its provider has been deactivated or ` +
        'changed since the switch started. Reactivate it, or cancel the switch. Nothing has moved.',
      { switchId: run.id }
    );
  }
}

async function takeLapsedLease(switchId: string, lease: Lease, now: Date): Promise<boolean> {
  const taken = await runAsSystem('embedding switch: take a stopped cut-over', () =>
    prisma.aiEmbeddingSwitch.updateMany({
      where: {
        id: switchId,
        state: 'switching',
        OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
      },
      data: { leaseUntil: lease.until },
    })
  );
  return taken.count > 0;
}

/**
 * For the `embeddingSwitch` job: finish a cut-over that stopped, once its lease
 * has lapsed, so a killed request does not leave search half moved until an
 * admin asks again. Null when there is none to resume.
 */
export async function resumeStalledCutover(
  options: CutoverOptions = {}
): Promise<CutoverOutcome | null> {
  const now = new Date();
  const stalled = await runAsSystem('embedding switch: find a stopped cut-over', () =>
    prisma.aiEmbeddingSwitch.findFirst({
      where: { state: 'switching', OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }] },
      select: SWITCH_SELECT,
    })
  );
  if (!stalled) return null;
  const lease: Lease = { until: new Date(now.getTime() + CUTOVER_LEASE_MS), lost: false };
  if (!(await takeLapsedLease(stalled.id, lease, now))) return null;
  logger.info('embedding switch: the job resumes a cut-over that stopped', {
    switchId: stalled.id,
  });
  return moveEveryGroup(stalled, lease, options);
}

/** Every group, oldest org first, the install org's group last; then the finish. */
async function moveEveryGroup(
  run: SwitchRow,
  lease: Lease,
  options: CutoverOptions
): Promise<CutoverOutcome> {
  const outcome: CutoverOutcome = { switchId: run.id, groupsMoved: 0, done: false };
  try {
    for (const group of await groupsToMove(run.id)) {
      if (!(await renew(run.id, lease))) return outcome;
      const moved = await moveGroup(run, group, lease);
      if (lease.lost) return outcome;
      if (moved) outcome.groupsMoved += 1;
      if (options.afterGroup) await options.afterGroup(group, moved);
    }
    if (!(await renew(run.id, lease))) return outcome;
    outcome.done = await finish(run, lease);
    return outcome;
  } finally {
    // Released only while it is still ours, so the next ask (or the job) can
    // resume a cut-over that stopped at once, not after the lease lapses.
    if (!lease.lost && !outcome.done) {
      await runAsSystem('embedding switch: release the cut-over', () =>
        prisma.aiEmbeddingSwitch.updateMany({
          where: { id: run.id, state: 'switching', leaseUntil: lease.until },
          data: { leaseUntil: null },
        })
      );
    }
  }
}

async function renew(switchId: string, lease: Lease): Promise<boolean> {
  if (lease.lost) return false;
  const until = new Date(Date.now() + CUTOVER_LEASE_MS);
  const renewed = await runAsSystem('embedding switch: renew the cut-over', () =>
    prisma.aiEmbeddingSwitch.updateMany({
      where: { id: switchId, state: 'switching', leaseUntil: lease.until },
      data: { leaseUntil: until },
    })
  );
  if (renewed.count === 0) {
    lease.lost = true;
    logger.warn('embedding switch: the cut-over lost its lease; another runner holds it', {
      switchId,
    });
    return false;
  }
  lease.until = until;
  return true;
}

/**
 * Every org holding chunks, side vectors or a progress row of this switch, in
 * any status, oldest first; the install org's group last.
 */
async function groupsToMove(switchId: string): Promise<CutoverGroup[]> {
  const orgIds = await runAsSystem('embedding switch: list every org to move', async () => {
    const [chunks, progress] = await Promise.all([
      prisma.aiKnowledgeChunk.groupBy({ by: ['orgId'], where: { orgId: { not: null } } }),
      prisma.aiEmbeddingSwitchOrg.findMany({
        where: { switchId, orgId: { not: null } },
        select: { orgId: true },
      }),
    ]);
    const ids = new Set<string>();
    for (const row of [...chunks, ...progress]) {
      if (row.orgId !== null && row.orgId !== INSTALL_ORG_ID) ids.add(row.orgId);
    }
    const orgs = await prisma.org.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    });
    return orgs.map((org) => org.id);
  });
  return [
    ...orgIds.map((orgId) => ({ orgId, withNoOrg: false })),
    { orgId: INSTALL_ORG_ID, withNoOrg: true },
  ];
}

function groupFilter(alias: string, group: CutoverGroup): Prisma.Sql {
  const column = Prisma.raw(`${alias}."orgId"`);
  return group.withNoOrg
    ? Prisma.sql`(${column} = ${group.orgId} OR ${column} IS NULL)`
    : Prisma.sql`${column} = ${group.orgId}`;
}

/**
 * Record each document of the group with a chunk that has no vector of the
 * new model as a failure of the switch, so the job embeds it after the switch.
 * One already recorded keeps its reason and tries.
 */
function recordUnfinished(
  tx: Prisma.TransactionClient,
  run: SwitchRow,
  filter: Prisma.Sql
): Promise<number> {
  return tx.$executeRaw`
    INSERT INTO ai_embedding_switch_failure
      (id, "switchId", "documentId", reason, tries, "orgId")
    SELECT gen_random_uuid()::text, ${run.id}, d."documentId", ${NOT_REEMBEDDED_REASON}, 0, d."orgId"
      FROM (SELECT DISTINCT c."documentId", c."orgId"
              FROM ai_knowledge_chunk c
             WHERE ${filter} AND c.embedding IS NULL) d
    ON CONFLICT ("switchId", "documentId") DO NOTHING
  `;
}

/** Move one group in one transaction. False when it was already moved (or the lease was lost). */
async function moveGroup(run: SwitchRow, group: CutoverGroup, lease: Lease): Promise<boolean> {
  const work = (): Promise<boolean> =>
    prisma.$transaction(
      async (tx) => {
        // Still switching, and still ours: a runner that lost the lease moves nothing.
        const held = await tx.$queryRaw<Array<{ state: string; leaseUntil: Date | null }>>`
          SELECT state, "leaseUntil" FROM ai_embedding_switch WHERE id = ${run.id} FOR SHARE
        `;
        if (
          held[0]?.state !== 'switching' ||
          held[0].leaseUntil?.getTime() !== lease.until.getTime()
        ) {
          lease.lost = true;
          return false;
        }
        // Never twice: a group marked switched has no side vectors left, and
        // moving it again would take every vector it has.
        const marked = await tx.aiEmbeddingSwitchOrg.findFirst({
          where: { switchId: run.id, orgId: group.orgId, state: ORG_SWITCHED_STATE },
          select: { id: true },
        });
        if (marked) return false;

        const c = groupFilter('c', group);
        const copied = await tx.$executeRaw`
          UPDATE ai_knowledge_chunk c
             SET embedding = v.embedding,
                 "embeddingModel" = v."embeddingModel",
                 "embeddingProvider" = v."embeddingProvider",
                 "embeddingDimension" = v."embeddingDimension",
                 "embeddedAt" = v."embeddedAt"
            FROM ai_knowledge_chunk_switch_vector v
           WHERE v."switchId" = ${run.id} AND v."chunkId" = c.id AND ${c}
        `;
        const cleared = await tx.$executeRaw`
          UPDATE ai_knowledge_chunk c
             SET embedding = NULL, "embeddingModel" = NULL, "embeddingProvider" = NULL,
                 "embeddingDimension" = NULL, "embeddedAt" = NULL
           WHERE ${c}
             AND (c.embedding IS NOT NULL OR c."embeddingModel" IS NOT NULL)
             AND NOT EXISTS (SELECT 1 FROM ai_knowledge_chunk_switch_vector v
                              WHERE v."switchId" = ${run.id} AND v."chunkId" = c.id)
        `;
        const unfinished = await recordUnfinished(tx, run, c);
        await tx.$executeRaw`
          DELETE FROM ai_knowledge_chunk_switch_vector v
           WHERE v."switchId" = ${run.id} AND ${groupFilter('v', group)}
        `;
        const marks = await tx.aiEmbeddingSwitchOrg.updateMany({
          where: {
            switchId: run.id,
            ...(group.withNoOrg
              ? { OR: [{ orgId: group.orgId }, { orgId: null }] }
              : { orgId: group.orgId }),
          },
          data: { state: ORG_SWITCHED_STATE },
        });
        const own = await tx.aiEmbeddingSwitchOrg.findFirst({
          where: { switchId: run.id, orgId: group.orgId },
          select: { id: true },
        });
        if (!own) {
          await tx.aiEmbeddingSwitchOrg.create({
            data: { switchId: run.id, orgId: group.orgId, state: ORG_SWITCHED_STATE },
          });
        }
        logger.info('embedding switch: moved an org to the new model', {
          switchId: run.id,
          orgId: group.orgId,
          withNoOrg: group.withNoOrg,
          chunksMoved: copied,
          chunksCleared: cleared,
          documentsUnfinished: unfinished,
          progressRows: marks.count + (own ? 0 : 1),
        });
        return true;
      },
      { timeout: MOVE_TIMEOUT_MS, maxWait: 10_000 }
    );
  return group.withNoOrg
    ? runAsSystem('embedding switch: move the install org and the documents of no org', work)
    : runAsOrg(group.orgId, work, { source: 'job' });
}

/**
 * After every group: clear any vector of another model an upload wrote while
 * the switch ran (and record its document), make the new model the install's
 * active model, and mark the switch done. One transaction.
 */
async function finish(run: SwitchRow, lease: Lease): Promise<boolean> {
  // The settings row exists before the transaction updates it.
  await getOrchestrationSettings();
  const done = await runAsSystem('embedding switch: finish the cut-over', () =>
    prisma.$transaction(
      async (tx) => {
        const held = await tx.$queryRaw<Array<{ state: string; leaseUntil: Date | null }>>`
          SELECT state, "leaseUntil" FROM ai_embedding_switch WHERE id = ${run.id} FOR UPDATE
        `;
        if (
          held[0]?.state !== 'switching' ||
          held[0].leaseUntil?.getTime() !== lease.until.getTime()
        ) {
          lease.lost = true;
          return false;
        }
        const stray = Prisma.sql`c.embedding IS NOT NULL AND (
          c."embeddingModel" IS DISTINCT FROM ${run.toModelId}
          OR c."embeddingDimension" IS DISTINCT FROM ${run.toDimensions})`;
        const strays = await tx.$executeRaw`
          UPDATE ai_knowledge_chunk c
             SET embedding = NULL, "embeddingModel" = NULL, "embeddingProvider" = NULL,
                 "embeddingDimension" = NULL, "embeddedAt" = NULL
           WHERE ${stray}
        `;
        if (strays > 0) await recordUnfinished(tx, run, Prisma.sql`TRUE`);
        await tx.aiOrchestrationSettings.updateMany({
          where: { slug: 'global' },
          data: { activeEmbeddingModelId: run.toProviderModelId },
        });
        await tx.aiEmbeddingSwitch.update({
          where: { id: run.id },
          data: { state: 'done', switchedAt: new Date(), leaseUntil: null },
        });
        if (strays > 0) {
          logger.info(
            'embedding switch: cleared vectors written with the old model during the cut-over',
            {
              switchId: run.id,
              chunks: strays,
            }
          );
        }
        return true;
      },
      { timeout: MOVE_TIMEOUT_MS, maxWait: 10_000 }
    )
  );
  if (done) {
    invalidateOrchestrationSettingsCache();
    logger.info('embedding switch: done', { switchId: run.id, toModelId: run.toModelId });
  }
  return done;
}
