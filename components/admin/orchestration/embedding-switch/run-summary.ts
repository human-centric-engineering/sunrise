/**
 * What the embedding switch card reads off a `Run` (§132 t-1254).
 *
 * Pure, so the card's rules (which state a row is in, what is unfinished,
 * which rows show) are tested without rendering. Everything comes from the
 * one `GET .../embeddings/switch`: nothing here asks the server per row.
 */

import type {
  EmbeddingSwitchRun,
  EmbeddingSwitchRunOrg,
  EmbeddingSwitchState,
} from '@/lib/orchestration/knowledge/embedding-switch/types';

/** States the card polls the `GET` in: progress moves without the admin doing anything. */
export const POLLING_STATES: readonly EmbeddingSwitchState[] = ['embedding', 'switching'];

/** How often the card re-reads the `GET` while polling. Progress moves once a maintenance tick. */
export const POLL_INTERVAL_MS = 5_000;

/** Rows a table shows before "Show all". */
export const ROW_CAP = 50;

/** States the run panel shows (a switch holds the install); any other shows the picker. */
export function isRunInProgress(run: EmbeddingSwitchRun): boolean {
  return run.state === 'embedding' || run.state === 'ready' || run.state === 'switching';
}

export function shouldPoll(run: EmbeddingSwitchRun | null): boolean {
  return run !== null && POLLING_STATES.includes(run.state);
}

/** A row's state as the table names it. */
export type OrgRowState = 'failed' | 'embedding' | 'waiting' | 'done';

export function orgRowState(org: EmbeddingSwitchRunOrg): OrgRowState {
  if (org.failed.length > 0) return 'failed';
  if (org.state === 'ready') return 'done';
  if (org.documentsDone === 0) return 'waiting';
  return 'embedding';
}

const ROW_ORDER: Record<OrgRowState, number> = { failed: 0, embedding: 1, done: 2, waiting: 3 };

/**
 * The table's rows: problems first, then those under way, then those done.
 * Orgs not started yet fold into one count, as the board draws them.
 */
export function tableRows(run: EmbeddingSwitchRun): {
  listed: EmbeddingSwitchRunOrg[];
  waiting: number;
} {
  const listed = run.orgs
    .filter((org) => orgRowState(org) !== 'waiting')
    .sort((a, b) => ROW_ORDER[orgRowState(a)] - ROW_ORDER[orgRowState(b)]);
  return { listed, waiting: run.orgs.length - listed.length };
}

/**
 * Documents not yet re-embedded in one org: those recorded as failed, and
 * any others it has not finished (a document added after the run went
 * `ready` moves its org back to embedding).
 */
export function unfinishedIn(org: EmbeddingSwitchRunOrg): { failed: number; pending: number } {
  const failed = org.failed.length;
  const pending = Math.max(0, org.documentsTotal - org.documentsDone - failed);
  return { failed, pending };
}

/** Every org with something unfinished, and how many documents in all. */
export function unfinished(run: EmbeddingSwitchRun): {
  count: number;
  orgs: EmbeddingSwitchRunOrg[];
} {
  let count = 0;
  const orgs: EmbeddingSwitchRunOrg[] = [];
  for (const org of run.orgs) {
    const { failed, pending } = unfinishedIn(org);
    if (failed + pending > 0) {
      count += failed + pending;
      orgs.push(org);
    }
  }
  return { count, orgs };
}

/** How far the run is, from 0 to 1, rounded down so it never reads 100% before it is. */
export function progressOf(run: EmbeddingSwitchRun): number {
  if (run.chunksTotal <= 0) return run.state === 'embedding' ? 0 : 1;
  return Math.floor((run.chunksDone / run.chunksTotal) * 100) / 100;
}

/** The value a model is picked by in the select: provider and id, since an id may be offered twice. */
export function candidateKey(model: { provider: string; modelId: string }): string {
  return `${model.provider}::${model.modelId}`;
}
