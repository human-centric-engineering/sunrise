/**
 * The read that answers `GET .../embeddings/switch`, in the `Run` shape the
 * design fixes (§132 t-1252, "Core: the API").
 *
 * One answer carries every org's progress, so the screen makes no call per
 * row. Every org's rows are read at once, so the read runs under the audited
 * system scope: the caller is a platform admin at the install org (the routes
 * refuse anyone else), and the answer is counts, costs and the names of failed
 * documents, nothing else of an org's.
 */

import { prisma } from '@/lib/db/client';
import {
  currentEmbeddingModel,
  listSwitchCandidates,
} from '@/lib/orchestration/knowledge/embedding-switch/models';
import {
  ORG_SWITCHED_STATE,
  REEMBEDDING_STATES,
  SWITCH_STATES,
  type EmbeddingSwitchOrgState,
  type EmbeddingSwitchRun,
  type EmbeddingSwitchRunOrg,
  type EmbeddingSwitchState,
  type EmbeddingSwitchView,
} from '@/lib/orchestration/knowledge/embedding-switch/types';
import { runAsSystem } from '@/lib/tenancy/context';

const RUN_INCLUDE = {
  startedBy: { select: { id: true, name: true } },
  orgs: {
    select: {
      orgId: true,
      state: true,
      documentsDone: true,
      documentsTotal: true,
      chunksDone: true,
      chunksTotal: true,
      costUsd: true,
      org: { select: { name: true } },
    },
    orderBy: { createdAt: 'asc' },
  },
  failures: {
    select: {
      orgId: true,
      documentId: true,
      reason: true,
      document: { select: { name: true } },
    },
    orderBy: { firstFailedAt: 'asc' },
  },
} as const;

/** Read one switch as a `Run`, or null when there is none of that id. */
export async function readEmbeddingSwitchRun(switchId: string): Promise<EmbeddingSwitchRun | null> {
  const row = await runAsSystem('embedding switch: read every org’s progress', () =>
    prisma.aiEmbeddingSwitch.findUnique({ where: { id: switchId }, include: RUN_INCLUDE })
  );
  return row ? toRun(row) : null;
}

/**
 * The latest switch, whatever its state: `embedding`, `ready` and `switching`
 * are the one running; `done` is the "after" the screen shows; `cancelled`
 * says the last one was cancelled. Null when none was ever started.
 */
export async function latestEmbeddingSwitchRun(): Promise<EmbeddingSwitchRun | null> {
  const row = await runAsSystem('embedding switch: read every org’s progress', () =>
    prisma.aiEmbeddingSwitch.findFirst({ orderBy: { startedAt: 'desc' }, include: RUN_INCLUDE })
  );
  return row ? toRun(row) : null;
}

/** `GET .../embeddings/switch`: the model in use, the latest run, and the models a switch could go to. */
export async function getEmbeddingSwitchView(): Promise<EmbeddingSwitchView> {
  const current = await currentEmbeddingModel();
  const [run, candidates] = await Promise.all([
    latestEmbeddingSwitchRun(),
    listSwitchCandidates(current),
  ]);
  return {
    current: current
      ? { modelId: current.modelId, provider: current.provider, dimensions: current.dimensions }
      : null,
    run,
    candidates,
  };
}

type RunRow = NonNullable<
  Awaited<ReturnType<typeof prisma.aiEmbeddingSwitch.findFirst<{ include: typeof RUN_INCLUDE }>>>
>;

/** A stored state, checked: the column is free text, written by this module alone. */
export function switchStateOf(value: string): EmbeddingSwitchState {
  const state = SWITCH_STATES.find((s) => s === value);
  if (!state) throw new Error(`Unknown embedding switch state "${value}"`);
  return state;
}

/** A stored org state as the `Run` answers it: an org the cut-over moved reads as finished. */
function orgStateOf(value: string): EmbeddingSwitchOrgState {
  return value === 'ready' || value === ORG_SWITCHED_STATE ? 'ready' : 'embedding';
}

function toRun(row: RunRow): EmbeddingSwitchRun {
  const orgs: EmbeddingSwitchRunOrg[] = row.orgs.map((org) => ({
    orgId: org.orgId,
    name: org.orgId === null ? null : (org.org?.name ?? null),
    documentsDone: org.documentsDone,
    documentsTotal: org.documentsTotal,
    state: orgStateOf(org.state),
    costUsd: org.costUsd,
    failed: row.failures
      .filter((f) => f.orgId === org.orgId)
      .map((f) => ({ documentId: f.documentId, name: f.document.name, reason: f.reason })),
  }));
  return {
    id: row.id,
    state: switchStateOf(row.state),
    fromModelId: row.fromModelId,
    toModelId: row.toModelId,
    startedAt: row.startedAt.toISOString(),
    startedBy: row.startedBy ? { id: row.startedBy.id, name: row.startedBy.name } : null,
    chunksDone: row.orgs.reduce((sum, org) => sum + org.chunksDone, 0),
    chunksTotal: row.orgs.reduce((sum, org) => sum + org.chunksTotal, 0),
    costUsd: row.orgs.reduce((sum, org) => sum + org.costUsd, 0),
    failedDocuments: row.failures.length,
    orgs,
    switchedAt: row.switchedAt ? row.switchedAt.toISOString() : null,
    // Only while the job re-embeds: a switch cancelled or cut over during an
    // outage keeps the mark on its row, and waits for nobody.
    providerUnreachableSince:
      row.unreachableSince && REEMBEDDING_STATES.includes(switchStateOf(row.state))
        ? row.unreachableSince.toISOString()
        : null,
  };
}
