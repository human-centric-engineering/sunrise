/**
 * The re-embedding step: a maintenance job that embeds every org's chunks
 * with the switch's new model and writes each vector to the side table,
 * beside the chunk, never over it (§132 t-1252, "Core: the switch":
 * Re-embedding and Ready).
 *
 * **Per org, through `forEachOrg`.** Each active org runs in its own scope, so
 * its reads and writes are confined to it by the row policy at `multi`, its
 * embed calls are held to its approved providers, and the vectors' `orgId` is
 * read off the chunk in the insert. The documents of no org are a group of
 * their own, read and written under the system scope.
 *
 * **In batches, resumable, never twice.** A run embeds at most
 * {@link CHUNKS_PER_ORG_PER_RUN} chunks per org, in calls of
 * {@link CHUNKS_PER_CALL}, and stores each call's vectors before the next
 * call. It picks only chunks with no side vector for this switch, so a run
 * stopped part way (a restart, a throw) leaves the next run the rest and
 * nothing to redo. One runner at a time is held by the switch's lease
 * (`leaseUntil`), and a write checks the switch is still re-embedding under a
 * share lock on its row, so a cancel never leaves a vector behind.
 *
 * **Failures.** A document whose embedding throws is recorded with the reason
 * and left out of the normal batches; each run tries again up to
 * {@link RETRIES_PER_ORG_PER_RUN} failed documents, tried longest ago first,
 * whose back-off has passed ({@link retryBackoffMs}), and a document whose
 * every chunk then has a vector loses its record.
 *
 * A fault of the provider fails no document (`provider-fault.ts`): the org's
 * group stops and the next run tries the same chunks. One that did not answer
 * at all stops the whole run, since every org embeds with the same provider,
 * and is recorded on the switch for the card to say (t-1285).
 *
 * **Ready.** After a run, each org's counts are refreshed; an org is `ready`
 * when every document is finished or failed. The switch is `ready` when every
 * active org and the no-org group are. A suspended org does not hold it back:
 * nothing runs for it, and its chunks are unfinished at the cut-over.
 *
 * **After the switch** (t-1253). With no switch re-embedding, a run first
 * resumes a cut-over that stopped and whose lease lapsed
 * (`resumeStalledCutover`); then, for the latest `done` switch, it embeds the
 * documents the cut-over left with no vector (failed, or accepted unfinished)
 * with the new model, now the model in use, straight onto the chunk: the same
 * batches, retries, back-off and payer, and each document's failure record
 * goes once every chunk has a vector of the new model (ruling 6).
 *
 * **Cost.** Each call's cost is logged with the org it was for, and marked as
 * whoever {@link whoPaysForEmbeddingSwitch} says pays: the operator by default
 * (the cost row carries no org, so no balance is debited and no cap counts it;
 * the org is on its metadata and on its progress row; and the call is held to
 * the global cap only, `runAsOperatorPaidCall`), or the org.
 */

import { Prisma } from '@prisma/client';

import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import {
  embedWithSwitchModel,
  type EmbedForSwitch,
  type SwitchEmbeddingModel,
} from '@/lib/orchestration/knowledge/embedding-switch/embed';
import {
  whoPaysForEmbeddingSwitch,
  type EmbeddingSwitchPayer,
  type EmbeddingSwitchPayerQuery,
} from '@/lib/orchestration/knowledge/embedding-switch/payer';
import {
  hostAnswered,
  mayBeTheDocument,
  providerFault,
  type ProviderFault,
} from '@/lib/orchestration/knowledge/embedding-switch/provider-fault';
import { resumeStalledCutover } from '@/lib/orchestration/knowledge/embedding-switch/cutover';
import {
  ORG_SWITCHED_STATE,
  REEMBEDDING_STATES,
} from '@/lib/orchestration/knowledge/embedding-switch/types';
import { calculateEmbeddingCost, logCost } from '@/lib/orchestration/llm/cost-tracker';
import { runAsOperatorPaidCall } from '@/lib/orchestration/llm/spend-caps';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { forEachOrg, isMultiTenant, runAsOrg, runAsSystem } from '@/lib/tenancy/context';
import { CostOperation } from '@/types/orchestration';

/** The most chunks one org has embedded in one job run. */
export const CHUNKS_PER_ORG_PER_RUN = 200;

/** Chunks per embed call: the embedder's own batch size. */
export const CHUNKS_PER_CALL = 100;

/** The failed documents one org tries again in one job run. */
export const RETRIES_PER_ORG_PER_RUN = 5;

/** Failed documents read per org per run, of which {@link RETRIES_PER_ORG_PER_RUN} are tried. */
const RETRY_CANDIDATES = 20;

/** Tries made at once, run after run, before a failed document backs off. */
export const RETRIES_BEFORE_BACKOFF = 3;

/**
 * How long a failed document waits before its next try: nothing for its first
 * {@link RETRIES_BEFORE_BACKOFF} tries, so a passing fault clears on the next
 * runs; then 15 minutes, doubling each try, at most a day. A document that
 * keeps failing at a vendor that bills the failed call costs a few calls a
 * day, not one a minute.
 */
export function retryBackoffMs(tries: number): number {
  if (tries < RETRIES_BEFORE_BACKOFF) return 0;
  const minutes = 15 * 2 ** (tries - RETRIES_BEFORE_BACKOFF);
  return Math.min(minutes, 24 * 60) * 60 * 1000;
}

/** How long one run holds the switch before another runner may take it. */
export const LEASE_MS = 10 * 60 * 1000;

/** How often a run renews its lease while it waits for one embed call. */
export const LEASE_RENEW_MS = LEASE_MS / 3;

/** What a job run needs that a test or a smoke may replace. */
export interface EmbeddingSwitchJobOptions {
  /** The embed call. Default: the switch's model through its provider row. */
  embed?: EmbedForSwitch;
  /** Who pays. Default: {@link whoPaysForEmbeddingSwitch}. */
  payer?: (query: EmbeddingSwitchPayerQuery) => EmbeddingSwitchPayer;
}

/** What one job run did, for the tick's log line. */
export interface EmbeddingSwitchJobResult {
  /** The switch it worked on, or null when none is re-embedding. */
  switchId: string | null;
  /** Chunks given a side vector in this run. */
  embedded: number;
  /** Documents whose embedding threw in this run. */
  failed: number;
  /** Groups (orgs, and the no-org group) that threw outside a document's embedding. */
  groupErrors: number;
  /** The switch reached `ready` in this run. */
  becameReady: boolean;
  /** This run resumed a cut-over that had stopped, and finished it (t-1253). */
  cutOver?: boolean;
  /**
   * Why nothing ran: no switch re-embedding (nor anything left after one), or
   * another runner (a job run or a cut-over) holds it. The holder may have died,
   * so `leased` counts as work for the idle gate: a tick must look again once
   * the lease lapses.
   */
  skipped?: 'no_switch' | 'leased';
  /**
   * A group of a running switch stopped on a provider's fault that passes on
   * its own (no answer, overloaded, rate limited), so this is work for the idle
   * gate: the next tick tries again (t-1285). Left out otherwise, and after the
   * switch, whose unfinished documents wait for the next sweep as before.
   */
  waitingForProvider?: true;
}

/** Where a run's vectors go: beside the chunk until the cut-over, onto it after. */
type StoreInto = 'side' | 'chunk';

interface GroupOutcome {
  embedded: number;
  failed: number;
}

/** The group's work, adding to `outcome` as it goes, so a throw keeps what was done before it. */
type GroupWork = (outcome: GroupOutcome) => Promise<void>;

interface SwitchRow {
  id: string;
  unreachableSince: Date | null;
  toModelId: string;
  toProvider: string;
  toDimensions: number;
  toProviderModelId: string;
}

const literal = (vector: number[]): string => `[${vector.join(',')}]`;

function orgFilter(alias: string, orgId: string | null): Prisma.Sql {
  const column = Prisma.raw(`${alias}."orgId"`);
  return orgId === null ? Prisma.sql`${column} IS NULL` : Prisma.sql`${column} = ${orgId}`;
}

function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.length > 1000 ? `${text.slice(0, 1000)}…` : text;
}

/**
 * Run one pass of the re-embedding job: every active org, then the no-org
 * group, then readiness. Safe to call from any scope; it enters the ones it
 * needs. The platform job (`embeddingSwitch`) calls it every tick.
 */
export async function runEmbeddingSwitchJob(
  options: EmbeddingSwitchJobOptions = {}
): Promise<EmbeddingSwitchJobResult> {
  const embed = options.embed ?? embedWithSwitchModel;
  const payer = options.payer ?? whoPaysForEmbeddingSwitch;
  const idle = { embedded: 0, failed: 0, groupErrors: 0, becameReady: false };

  const run = await prisma.aiEmbeddingSwitch.findFirst({
    where: { state: { in: [...REEMBEDDING_STATES] } },
    orderBy: { startedAt: 'desc' },
    select: {
      id: true,
      toModelId: true,
      toProvider: true,
      toDimensions: true,
      toProviderModelId: true,
      unreachableSince: true,
    },
  });
  if (!run) {
    const resumed = await resumeStalledCutover();
    if (resumed) return { switchId: resumed.switchId, ...idle, cutOver: resumed.done };
    return runAfterSwitch(embed, payer);
  }
  return runGroups(run, [...REEMBEDDING_STATES], 'side', embed, payer);
}

/**
 * One pass over every group for `run`, holding its lease while it is in one of
 * `states`: re-embedding into the side table, or, after the switch, embedding
 * the documents it left without a vector onto the chunk.
 */
async function runGroups(
  run: SwitchRow,
  states: string[],
  into: StoreInto,
  embed: EmbedForSwitch,
  payer: (query: EmbeddingSwitchPayerQuery) => EmbeddingSwitchPayer
): Promise<EmbeddingSwitchJobResult> {
  const idle = { embedded: 0, failed: 0, groupErrors: 0, becameReady: false };
  const now = new Date();
  // The lease's end is this run's token: renewed before each group, released
  // only while it is still ours, so a run that outlives it never clears the
  // lease of the run that took over.
  const lease = { until: new Date(now.getTime() + LEASE_MS), lost: false };
  const leased = await prisma.aiEmbeddingSwitch.updateMany({
    where: {
      id: run.id,
      state: { in: states },
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
    },
    data: { leaseUntil: lease.until },
  });
  if (leased.count === 0) return { switchId: run.id, ...idle, skipped: 'leased' };

  const totals = { embedded: 0, failed: 0, groupErrors: 0 };
  const add = (outcome: GroupOutcome): void => {
    totals.embedded += outcome.embedded;
    totals.failed += outcome.failed;
  };
  const faults = new Set<ProviderFault>();
  const host: HostState = {
    askFirst: into === 'side' && run.unreachableSince !== null,
    answeredJustNow: false,
  };
  const guarded = async (orgId: string | null, work: GroupWork): Promise<void> => {
    const outcome: GroupOutcome = { embedded: 0, failed: 0 };
    try {
      await work(outcome);
    } catch (err) {
      totals.groupErrors += 1;
      const fault = providerFault(err);
      if (fault) faults.add(fault);
      logger.error('embedding switch: re-embedding failed for an org', {
        switchId: run.id,
        orgId,
        error: errorText(err),
      });
    } finally {
      add(outcome);
    }
  };

  // Before each group: still re-embedding, and still ours. A cancel, or a run
  // that took the lease over, stops this one before its next vendor call.
  const mayGoOn = async (): Promise<boolean> => {
    if (lease.lost) return false;
    const until = new Date(Date.now() + LEASE_MS);
    const renewed = await prisma.aiEmbeddingSwitch.updateMany({
      where: { id: run.id, state: { in: states }, leaseUntil: lease.until },
      data: { leaseUntil: until },
    });
    if (renewed.count === 0) {
      lease.lost = true;
      return false;
    }
    lease.until = until;
    return true;
  };
  // One call can outlast the lease: a batch may wait five minutes for its
  // answer, and some providers try it three times. Renewed while it runs, or
  // another runner would send the same batch and this one record nothing.
  const embedHoldingLease: EmbedForSwitch = async (texts, model) => {
    let renewing = Promise.resolve();
    const timer = setInterval(() => {
      renewing = renewing
        .then(() => mayGoOn())
        .then(
          () => undefined,
          () => undefined
        );
    }, LEASE_RENEW_MS);
    try {
      return await embed(texts, model);
    } finally {
      clearInterval(timer);
      // Never beside the next renewal: each goes by the end the last one set.
      await renewing;
    }
  };
  const group = async (orgId: string | null): Promise<void> => {
    // No answer for one org is none for the rest: each would wait for the same
    // host in turn, and the lease is ten minutes.
    if (faults.has('unreachable') || !(await mayGoOn())) return;
    await guarded(orgId, (outcome) =>
      into === 'side'
        ? reembedGroup(run, orgId, embedHoldingLease, payer, mayGoOn, host, outcome)
        : embedAfterSwitchGroup(run, orgId, embedHoldingLease, payer, mayGoOn, host, outcome)
    );
  };

  let becameReady = false;
  try {
    await forEachOrg((orgId) => group(orgId));
    await runAsSystem('embedding switch: re-embed the documents of no org', () => group(null));
    // Not when a group threw, or the run stopped early: a group that did not
    // finish its pass may have chunks no progress row counts yet.
    if (into === 'side' && totals.groupErrors === 0 && !lease.lost) {
      becameReady = await markReadyIfFinished(run.id);
    }
    if (into === 'side' && !lease.lost) {
      await recordReachability(run, faults, totals);
    }
  } finally {
    if (!lease.lost) {
      await prisma.aiEmbeddingSwitch.updateMany({
        where: { id: run.id, leaseUntil: lease.until },
        data: { leaseUntil: null },
      });
    }
  }
  if (totals.embedded > 0 || totals.failed > 0 || becameReady) {
    logger.info('embedding switch: job run', { switchId: run.id, ...totals, becameReady });
  }
  const waiting = into === 'side' && (faults.has('unreachable') || faults.has('busy'));
  return {
    switchId: run.id,
    ...totals,
    becameReady,
    ...(waiting ? { waitingForProvider: true as const } : {}),
  };
}

/**
 * Keep on the switch since when its provider has not answered (t-1285).
 *
 * The time of the first run that got no answer stands while the outage lasts;
 * a run that embedded something before losing the host starts a new one. It is
 * cleared by the first run that gets through (it embedded something, or no group
 * threw in it), and by one stopped by another fault of the provider: a host that
 * limits the rate or refuses the key has answered, and behind a spend cap nobody
 * is waiting for it, so the card must not go on saying it cannot be reached.
 * Only a run whose groups threw for reasons of ours leaves it: it learnt nothing.
 */
async function recordReachability(
  run: SwitchRow,
  faults: ReadonlySet<ProviderFault>,
  totals: { embedded: number; groupErrors: number }
): Promise<void> {
  const unreachable = faults.has('unreachable');
  let unreachableSince: Date | null;
  if (unreachable) {
    if (run.unreachableSince !== null && totals.embedded === 0) return;
    unreachableSince = new Date();
  } else {
    const learnt = totals.embedded > 0 || totals.groupErrors === 0 || faults.size > 0;
    if (run.unreachableSince === null || !learnt) return;
    unreachableSince = null;
  }
  await prisma.aiEmbeddingSwitch.updateMany({
    where: { id: run.id },
    data: { unreachableSince },
  });
  if (unreachable) {
    logger.warn('embedding switch: the provider does not answer; trying again every tick', {
      switchId: run.id,
      provider: run.toProvider,
    });
  } else {
    logger.info('embedding switch: no longer waiting for the provider to answer', {
      switchId: run.id,
    });
  }
}

interface PendingChunk {
  id: string;
  documentId: string;
  content: string;
}

/** Chunks of the group with no side vector yet, of the given documents or of any not failed. */
async function pendingChunks(
  switchId: string,
  orgId: string | null,
  limit: number,
  documentIds: string[] | null
): Promise<PendingChunk[]> {
  if (limit <= 0) return [];
  const which =
    documentIds === null
      ? Prisma.sql`NOT EXISTS (SELECT 1 FROM ai_embedding_switch_failure f
                                WHERE f."switchId" = ${switchId} AND f."documentId" = c."documentId")`
      : Prisma.sql`c."documentId" = ANY(${documentIds}::text[])`;
  return prisma.$queryRaw<PendingChunk[]>`
    SELECT c.id, c."documentId", c.content
      FROM ai_knowledge_chunk c
     WHERE ${orgFilter('c', orgId)}
       AND NOT EXISTS (SELECT 1 FROM ai_knowledge_chunk_switch_vector v
                        WHERE v."switchId" = ${switchId} AND v."chunkId" = c.id)
       AND ${which}
     ORDER BY c."documentId", c.position NULLS LAST, c.id
     LIMIT ${limit}
  `;
}

/** One org's (or the no-org group's) share of a run. */
async function reembedGroup(
  run: SwitchRow,
  orgId: string | null,
  embed: EmbedForSwitch,
  payer: (query: EmbeddingSwitchPayerQuery) => EmbeddingSwitchPayer,
  mayGoOn: () => Promise<boolean>,
  host: HostState,
  outcome: GroupOutcome
): Promise<void> {
  const model: SwitchEmbeddingModel = {
    modelId: run.toModelId,
    provider: run.toProvider,
    dimensions: run.toDimensions,
    providerModelId: run.toProviderModelId,
  };
  const paidBy: EmbeddingSwitchPayer =
    orgId === null ? 'operator' : payer({ orgId, switchId: run.id, toModelId: run.toModelId });
  const ask = (): Promise<unknown> =>
    callAndLogCost(run, orgId, model, [PROBE_TEXT], embed, paidBy);

  // Failed documents first, a few a run, longest waiting first and each only
  // once its back-off has passed, with at most one call's worth of their
  // chunks between them, so a large document that keeps failing cannot take
  // the budget from the rest; then the rest. A failed document with nothing
  // left to embed (re-chunked, say) loses its record here.
  const now = Date.now();
  const failures = await prisma.aiEmbeddingSwitchFailure.findMany({
    where: { switchId: run.id, orgId },
    orderBy: { lastFailedAt: 'asc' },
    take: RETRY_CANDIDATES,
    select: { documentId: true, tries: true, lastFailedAt: true },
  });
  const retried: string[] = [];
  const retryChunks: PendingChunk[] = [];
  for (const failure of failures) {
    if (retried.length >= RETRIES_PER_ORG_PER_RUN) break;
    if (failure.lastFailedAt.getTime() + retryBackoffMs(failure.tries) > now) continue;
    const left = CHUNKS_PER_CALL - retryChunks.length;
    if (left <= 0) break;
    const pending = await pendingChunks(run.id, orgId, left, [failure.documentId]);
    if (pending.length === 0) {
      await clearFailureIfFinished(run.id, failure.documentId);
      continue;
    }
    retried.push(failure.documentId);
    retryChunks.push(...pending);
  }
  const freshChunks = await pendingChunks(
    run.id,
    orgId,
    CHUNKS_PER_ORG_PER_RUN - retryChunks.length,
    null
  );
  const chunks = [...retryChunks, ...freshChunks];

  if (chunks.length > 0) await ensureProgressRow(run.id, orgId);

  const byDocument = new Map<string, PendingChunk[]>();
  for (const chunk of chunks) {
    const list = byDocument.get(chunk.documentId) ?? [];
    list.push(chunk);
    byDocument.set(chunk.documentId, list);
  }

  for (const [documentId, documentChunks] of byDocument) {
    let threw = false;
    for (let i = 0; i < documentChunks.length; i += CHUNKS_PER_CALL) {
      const batch = documentChunks.slice(i, i + CHUNKS_PER_CALL);
      // A cancel, or another runner holding the lease: no more vendor calls.
      if (!(await mayGoOn())) return;
      await askFirst(host, ask);
      let written: number | null;
      try {
        written = await embedAndStore(run, orgId, model, batch, embed, paidBy, 'side');
      } catch (err) {
        // A fault of the provider, not of this document, fails no document:
        // the group stops, the run counts it, and the switch is not marked
        // ready on it. The next run tries the same chunks again.
        if ((await whoseFault(err, host, mayGoOn, ask)) !== 'document') throw err;
        host.answeredJustNow = false;
        threw = true;
        outcome.failed += 1;
        await recordFailure(run.id, orgId, documentId, errorText(err));
        break;
      }
      host.answeredJustNow = false;
      // The switch was cancelled, or moved on: stop this group (and the
      // run: the next `mayGoOn` finds it so).
      if (written === null) return;
      outcome.embedded += written;
    }
    if (!threw && retried.includes(documentId)) await clearFailureIfFinished(run.id, documentId);
  }

  await refreshProgress(run.id, orgId);
}

/** The text asked about when a failure could be one document's doing. */
const PROBE_TEXT = 'ping';

/** What a run knows of its provider's host. */
interface HostState {
  /** The last run got no answer: ask about a short text before sending a document. */
  askFirst: boolean;
  /** It answered that short text, and no document has been sent since. */
  answeredJustNow: boolean;
}

/**
 * At the start of a run whose predecessor got no answer, ask the host about a
 * short text. Down still, no document is sent. Up, a document that then gets no
 * answer is the one that brings the host down, even if it is down again by the
 * time `whoseFault` asks. One org's call refused on this side (its spend cap,
 * its approved providers) never reached the host, so the next org asks.
 */
async function askFirst(host: HostState, ask: () => Promise<unknown>): Promise<void> {
  if (!host.askFirst) return;
  try {
    await ask();
  } catch (err) {
    if (hostAnswered(err)) Object.assign(host, { askFirst: false, answeredJustNow: true });
    if (providerFault(err) !== null) throw err;
    return;
  }
  host.askFirst = false;
  host.answeredJustNow = true;
}

/**
 * Whose fault a failed call is. Where either could be (`mayBeTheDocument`), the
 * host is asked about a short text: if it answers, in whatever way, the document
 * is what it could not take. If it does not, it is down, and whether the document
 * brought it down is not known: `unsure`.
 */
async function whoseFault(
  err: unknown,
  host: HostState,
  mayGoOn: () => Promise<boolean>,
  ask: () => Promise<unknown>
): Promise<'provider' | 'document' | 'unsure'> {
  const fault = providerFault(err);
  if (fault === null) return 'document';
  if (!mayBeTheDocument(err)) return 'provider';
  if (fault === 'unreachable' && host.answeredJustNow) return 'document';
  if (!(await mayGoOn())) return 'provider';
  try {
    await ask();
    return 'document';
  } catch (asked) {
    if (providerFault(asked) === null) return 'document';
    return fault === 'unreachable' ? 'unsure' : 'provider';
  }
}

/** One embed call for a group, in its scope and on its payer's account, with its cost logged. */
async function callAndLogCost(
  run: SwitchRow,
  orgId: string | null,
  model: SwitchEmbeddingModel,
  texts: string[],
  embed: EmbedForSwitch,
  paidBy: EmbeddingSwitchPayer
): Promise<Awaited<ReturnType<EmbedForSwitch>>> {
  // At `multi` a vendor call must run as an org, so its approved providers
  // apply. The documents of no org are the platform's: the install org's.
  // The operator's call is held to the global cap only, not the org's cap,
  // balance or price list: it is not charged to the org.
  const call = (): Promise<Awaited<ReturnType<EmbedForSwitch>>> =>
    paidBy === 'operator' ? runAsOperatorPaidCall(() => embed(texts, model)) : embed(texts, model);
  const result =
    orgId === null && isMultiTenant() ? await runAsOrg(INSTALL_ORG_ID, call) : await call();

  await logSwitchCost(run, orgId, result, paidBy);
  // The org's spend is what the vendor billed, whether or not the answer is
  // stored below: a call answered at the wrong width was paid for too.
  const cost = calculateEmbeddingCost(model.modelId, result.inputTokens);
  const costUsd = result.isLocal || cost.isLocal ? 0 : cost.totalCostUsd;
  await prisma.aiEmbeddingSwitchOrg.updateMany({
    where: { switchId: run.id, orgId },
    data: { costUsd: { increment: costUsd }, inputTokens: { increment: result.inputTokens } },
  });
  return result;
}

/**
 * Embed one batch and store its vectors. Returns how many were stored, or null
 * when the switch is no longer re-embedding (nothing stored). Throws when the
 * embed call does, or answers vectors of another width.
 */
async function embedAndStore(
  run: SwitchRow,
  orgId: string | null,
  model: SwitchEmbeddingModel,
  batch: PendingChunk[],
  embed: EmbedForSwitch,
  paidBy: EmbeddingSwitchPayer,
  into: StoreInto
): Promise<number | null> {
  const result = await callAndLogCost(
    run,
    orgId,
    model,
    batch.map((c) => c.content),
    embed,
    paidBy
  );

  const wrong = result.embeddings.find((e) => e.length !== model.dimensions);
  if (wrong || result.embeddings.length !== batch.length) {
    throw new Error(
      `The embedding model "${model.modelId}" answered ${result.embeddings.length} vectors of ` +
        `${wrong?.length ?? model.dimensions} dimensions for ${batch.length} chunks; ` +
        `${model.dimensions} were expected. Correct the dimensions recorded for the model.`
    );
  }

  return prisma.$transaction(async (tx) => {
    // A share lock on the switch: a cancel's update waits for this write, and
    // a write after a cancel sees it and stores nothing.
    const state = await tx.$queryRaw<Array<{ state: string }>>`
      SELECT state FROM ai_embedding_switch WHERE id = ${run.id} FOR SHARE
    `;
    if (into === 'chunk') {
      // After the switch: only while it is done, and onto a chunk that has
      // no vector of the new model (an upload may have given it one since).
      if (state[0]?.state !== 'done') return null;
      return tx.$executeRaw`
        UPDATE ai_knowledge_chunk c
           SET embedding = u.v::vector, "embeddingModel" = ${model.modelId},
               "embeddingProvider" = ${result.providerType},
               "embeddingDimension" = ${model.dimensions}, "embeddedAt" = now()
          FROM unnest(${batch.map((c) => c.id)}::text[], ${result.embeddings.map(literal)}::text[])
               AS u(id, v)
         WHERE c.id = u.id AND ${orgFilter('c', orgId)} AND ${lacksNewVector(model)}
      `;
    }
    if (!REEMBEDDING_STATES.some((s) => s === state[0]?.state)) return null;

    const stored = await tx.$executeRaw`
      INSERT INTO ai_knowledge_chunk_switch_vector
        ("switchId", "chunkId", embedding, "embeddingModel", "embeddingProvider",
         "embeddingDimension", "orgId")
      SELECT ${run.id}, c.id, u.v::vector, ${model.modelId}, ${result.providerType},
             ${model.dimensions}, c."orgId"
        FROM unnest(${batch.map((c) => c.id)}::text[], ${result.embeddings.map(literal)}::text[])
             AS u(id, v)
        JOIN ai_knowledge_chunk c ON c.id = u.id
       WHERE ${orgFilter('c', orgId)}
      ON CONFLICT ("switchId", "chunkId") DO NOTHING
    `;
    return stored;
  });
}

/**
 * The cost row for one embed call. The operator's: written with no org, so no
 * org's balance is charged and no org's cap counts it, with the org on its
 * metadata. The org's: written in the org, as any call of its own.
 */
async function logSwitchCost(
  run: SwitchRow,
  orgId: string | null,
  result: Awaited<ReturnType<EmbedForSwitch>>,
  paidBy: EmbeddingSwitchPayer
): Promise<void> {
  const write = () =>
    logCost({
      model: run.toModelId,
      provider: result.providerType,
      ownKey: result.ownKey,
      inputTokens: result.inputTokens,
      outputTokens: 0,
      operation: CostOperation.EMBEDDING,
      isLocal: result.isLocal,
      metadata: { kind: 'embedding_switch', switchId: run.id, forOrgId: orgId, paidBy },
    });
  if (paidBy === 'org' && orgId !== null) {
    await write();
    return;
  }
  await runAsSystem('embedding switch: the operator pays for re-embedding', write);
}

/** Make sure the group has a progress row: an org that gained chunks after the start has none. */
async function ensureProgressRow(switchId: string, orgId: string | null): Promise<void> {
  const found = await prisma.aiEmbeddingSwitchOrg.findFirst({
    where: { switchId, orgId },
    select: { id: true },
  });
  if (!found) await prisma.aiEmbeddingSwitchOrg.create({ data: { switchId, orgId } });
}

async function recordFailure(
  switchId: string,
  orgId: string | null,
  documentId: string,
  reason: string
): Promise<void> {
  logger.warn('embedding switch: a document failed to re-embed', { switchId, orgId, documentId });
  const now = new Date();
  await prisma.aiEmbeddingSwitchFailure.upsert({
    where: { switchId_documentId: { switchId, documentId } },
    create: { switchId, documentId, reason, orgId },
    update: { reason, tries: { increment: 1 }, lastFailedAt: now },
  });
}

async function clearFailureIfFinished(switchId: string, documentId: string): Promise<void> {
  const left = await prisma.aiKnowledgeChunk.count({
    where: { documentId, switchVectors: { none: { switchId } } },
  });
  if (left === 0)
    await prisma.aiEmbeddingSwitchFailure.deleteMany({ where: { switchId, documentId } });
}

/** Recount the group's progress and set its state. */
async function refreshProgress(switchId: string, orgId: string | null): Promise<void> {
  const rows = await prisma.$queryRaw<
    Array<{
      documentsTotal: number;
      documentsDone: number;
      chunksTotal: number;
      chunksDone: number;
      documentsLeft: number;
    }>
  >`
    WITH d AS (
      SELECT c."documentId" AS doc, count(*)::int AS n, count(v."chunkId")::int AS done
        FROM ai_knowledge_chunk c
        LEFT JOIN ai_knowledge_chunk_switch_vector v
          ON v."switchId" = ${switchId} AND v."chunkId" = c.id
       WHERE ${orgFilter('c', orgId)}
       GROUP BY c."documentId"
    )
    SELECT count(*)::int AS "documentsTotal",
           (count(*) FILTER (WHERE done = n))::int AS "documentsDone",
           COALESCE(sum(n), 0)::int AS "chunksTotal",
           COALESCE(sum(done), 0)::int AS "chunksDone",
           (count(*) FILTER (WHERE done < n AND NOT EXISTS (
              SELECT 1 FROM ai_embedding_switch_failure f
               WHERE f."switchId" = ${switchId} AND f."documentId" = d.doc)))::int AS "documentsLeft"
      FROM d
  `;
  const counts = rows[0];
  if (!counts) return;
  const { documentsLeft, ...data } = counts;
  // Never over a row the cut-over has marked: a run that passed its state
  // check before the cut-over took the switch may reach here after the org
  // moved, and its recount (no side vectors left) would undo the mark that
  // says which model the org searches with, and that keeps it from being
  // moved twice (t-1253).
  await prisma.aiEmbeddingSwitchOrg.updateMany({
    where: { switchId, orgId, state: { not: ORG_SWITCHED_STATE } },
    data: { ...data, state: documentsLeft === 0 ? 'ready' : 'embedding' },
  });
}

/**
 * Move the switch to `ready` when every group that can run is: each active
 * org's row and the no-org group's. A suspended org's does not hold it.
 */
async function markReadyIfFinished(switchId: string): Promise<boolean> {
  return runAsSystem('embedding switch: is every org finished', async () => {
    const rows = await prisma.aiEmbeddingSwitchOrg.findMany({
      where: { switchId },
      select: { orgId: true, state: true, org: { select: { status: true } } },
    });
    const holding = rows.filter(
      (row) => row.state !== 'ready' && (row.orgId === null || row.org?.status === 'ACTIVE')
    );
    if (holding.length > 0) return false;
    const moved = await prisma.aiEmbeddingSwitch.updateMany({
      where: { id: switchId, state: 'embedding' },
      data: { state: 'ready', readyAt: new Date() },
    });
    if (moved.count > 0) logger.info('embedding switch: ready', { switchId });
    return moved.count > 0;
  });
}

// ─── After the switch (t-1253) ───────────────────────────────────────────────

/** A chunk with no vector of the new model: none at all, or one of another model or width. */
function lacksNewVector(model: { modelId: string; dimensions: number }): Prisma.Sql {
  return Prisma.sql`(c.embedding IS NULL
    OR c."embeddingModel" IS DISTINCT FROM ${model.modelId}
    OR c."embeddingDimension" IS DISTINCT FROM ${model.dimensions})`;
}

/**
 * The latest switch, when it is `done` and has documents left to embed. A
 * later switch started since takes those documents up itself: its job embeds
 * every chunk with no side vector.
 */
async function runAfterSwitch(
  embed: EmbedForSwitch,
  payer: (query: EmbeddingSwitchPayerQuery) => EmbeddingSwitchPayer
): Promise<EmbeddingSwitchJobResult> {
  const idle = { embedded: 0, failed: 0, groupErrors: 0, becameReady: false };
  const latest = await prisma.aiEmbeddingSwitch.findFirst({
    where: { state: { not: 'cancelled' } },
    orderBy: { startedAt: 'desc' },
    select: {
      id: true,
      state: true,
      switchedAt: true,
      toModelId: true,
      toProvider: true,
      toDimensions: true,
      toProviderModelId: true,
      unreachableSince: true,
    },
  });
  // A cut-over holds it: `resumeStalledCutover` found no lapsed lease.
  if (latest?.state === 'switching') return { switchId: latest.id, ...idle, skipped: 'leased' };
  if (latest?.state !== 'done') return { switchId: null, ...idle, skipped: 'no_switch' };
  // An upload that embedded with the old model and wrote its chunks after the
  // cut-over finished holds vectors no search reads. For the first hour after
  // the switch (an upload in flight ends well within it), record each such
  // document, so the pass below embeds it with the new model.
  if (latest.switchedAt && Date.now() - latest.switchedAt.getTime() < STRAY_SWEEP_MS) {
    await recordStrayDocuments(latest);
  }
  // Only documents a run here can embed: of an active org or of no org. A
  // suspended org's wait for it to return, and hold no lease meanwhile.
  const left = await prisma.aiEmbeddingSwitchFailure.findFirst({
    where: { switchId: latest.id, OR: [{ orgId: null }, { org: { status: 'ACTIVE' } }] },
    select: { id: true },
  });
  if (!left) return { switchId: null, ...idle, skipped: 'no_switch' };
  return runGroups(latest, ['done'], 'chunk', embed, payer);
}

/** How long after a cut-over the job looks for chunks an upload in flight wrote with the old model. */
export const STRAY_SWEEP_MS = 60 * 60 * 1000;

/** Record, as failures of the switch, documents with a chunk holding a vector of another model. */
async function recordStrayDocuments(run: SwitchRow): Promise<void> {
  const recorded = await prisma.$executeRaw`
    INSERT INTO ai_embedding_switch_failure (id, "switchId", "documentId", reason, tries, "orgId")
    SELECT gen_random_uuid()::text, ${run.id}, d."documentId", ${STRAY_REASON}, 0, d."orgId"
      FROM (SELECT DISTINCT c."documentId", c."orgId"
              FROM ai_knowledge_chunk c
             WHERE c.embedding IS NOT NULL
               AND (c."embeddingModel" IS DISTINCT FROM ${run.toModelId}
                    OR c."embeddingDimension" IS DISTINCT FROM ${run.toDimensions})) d
    ON CONFLICT ("switchId", "documentId") DO NOTHING
  `;
  if (recorded > 0) {
    logger.info('embedding switch: documents written with the old model after the switch', {
      switchId: run.id,
      documents: recorded,
    });
  }
}

const STRAY_REASON =
  'Embedded with the old model while the switch finished: it is out of search until the maintenance job embeds it with the new model.';

async function chunksWithoutNewVector(
  run: SwitchRow,
  orgId: string | null,
  documentId: string,
  limit: number
): Promise<PendingChunk[]> {
  if (limit <= 0) return [];
  return prisma.$queryRaw<PendingChunk[]>`
    SELECT c.id, c."documentId", c.content
      FROM ai_knowledge_chunk c
     WHERE ${orgFilter('c', orgId)} AND c."documentId" = ${documentId}
       AND ${lacksNewVector({ modelId: run.toModelId, dimensions: run.toDimensions })}
     ORDER BY c.position NULLS LAST, c.id
     LIMIT ${limit}
  `;
}

/**
 * One group's documents left without a vector by the cut-over: a few a run,
 * longest waiting first, each once its back-off has passed, with at most one
 * call's worth of chunks each. A document whose every chunk has a vector of
 * the new model loses its record.
 */
async function embedAfterSwitchGroup(
  run: SwitchRow,
  orgId: string | null,
  embed: EmbedForSwitch,
  payer: (query: EmbeddingSwitchPayerQuery) => EmbeddingSwitchPayer,
  mayGoOn: () => Promise<boolean>,
  host: HostState,
  outcome: GroupOutcome
): Promise<void> {
  const model: SwitchEmbeddingModel = {
    modelId: run.toModelId,
    provider: run.toProvider,
    dimensions: run.toDimensions,
    providerModelId: run.toProviderModelId,
  };
  const paidBy: EmbeddingSwitchPayer =
    orgId === null ? 'operator' : payer({ orgId, switchId: run.id, toModelId: run.toModelId });
  const ask = (): Promise<unknown> =>
    callAndLogCost(run, orgId, model, [PROBE_TEXT], embed, paidBy);
  const now = Date.now();
  const failures = await prisma.aiEmbeddingSwitchFailure.findMany({
    where: { switchId: run.id, orgId },
    orderBy: { lastFailedAt: 'asc' },
    take: RETRY_CANDIDATES,
    select: { documentId: true, tries: true, lastFailedAt: true },
  });
  let tried = 0;
  for (const failure of failures) {
    if (tried >= RETRIES_PER_ORG_PER_RUN) break;
    if (failure.lastFailedAt.getTime() + retryBackoffMs(failure.tries) > now) continue;
    const chunks = await chunksWithoutNewVector(run, orgId, failure.documentId, CHUNKS_PER_CALL);
    if (chunks.length > 0) {
      tried += 1;
      if (!(await mayGoOn())) return;
      let written: number | null;
      try {
        written = await embedAndStore(run, orgId, model, chunks, embed, paidBy, 'chunk');
      } catch (err) {
        const whose = await whoseFault(err, host, mayGoOn, ask);
        if (whose === 'provider') throw err;
        outcome.failed += 1;
        await recordFailure(run.id, orgId, failure.documentId, errorText(err));
        // The host is down, and this document may be why. After the switch no
        // run is marked as waiting, so nothing would ask first next time: the
        // counted try makes the document wait its turn, and the run stops.
        if (whose === 'unsure') throw err;
        continue;
      }
      if (written === null) return;
      outcome.embedded += written;
    }
    const remaining = await chunksWithoutNewVector(run, orgId, failure.documentId, 1);
    if (remaining.length === 0) {
      await prisma.aiEmbeddingSwitchFailure.deleteMany({
        where: { switchId: run.id, documentId: failure.documentId },
      });
    }
  }
}
