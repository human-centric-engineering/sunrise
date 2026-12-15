/**
 * Smoke: the embedding switch's cut-over, on the real database (§132 t-1253).
 *
 *   npm run smoke:embedding-switch-cutover
 *
 * Runs at TENANCY_MODE=multi (the npm script sets it), so each org's move and
 * search run in its own scope, as the routes and the job run them; in CI's
 * `smoke-multi` job it runs as the restricted app role with the row policies
 * forced. The unit suite mocks Prisma: nothing there moves a vector. This does,
 * with two orgs (A made before B, so moved first) and documents of no org:
 *
 *   [7] Before the switch is ready, the cut-over answers 409 SWITCH_NOT_READY.
 *   [3] With one document failed, the cut-over without `acceptUnfinished`
 *       answers 422 DOCUMENTS_UNFINISHED with the count, and changes nothing.
 *   [1] With it, the cut-over moves A, then stops between A's move and B's:
 *       there, A's search answers only rows of the new model and B's only rows
 *       of the old, both non-empty.
 *   [4] Run again, it finishes without moving A twice: A's rows keep their new
 *       vectors (a second move would have cleared them), the counts of rows by
 *       model are as expected, and no embed call was made by the cut-over.
 *   [2] After it, both orgs' searches return the same chunk ids as before the
 *       start, from the new model; the active model is the new one; no side
 *       row is left; no chunk holds a vector of the old model.
 *   [3] The failed document's chunks have no vector, its row is still there,
 *       and a later job run gives them vectors of the new model.
 *   [5] A's message vector of the old model is removed by the backfill job's
 *       batch, and the backfill embeds the message again with the new model.
 *   [8] Config health's mixed-store check is silent after the switch, and
 *       names a chunk of another model once one is stored with no switch
 *       running.
 *
 * Every embed call is the smoke's own (a stub for the job; for search, a local
 * provider whose requests this smoke answers): no provider is called. It
 * refuses to start while the install has an embedding model pinned, a switch
 * running, or vectors of its own (a cut-over moves every org), so it never
 * changes an operator's data. Every row it makes is prefixed `smoke-esc` and
 * removed at the end, and at the start of the next run should this one be
 * killed; chunks of other documents the switch embedded lose those vectors
 * again.
 */
import '@/prisma/load-env';

import { prisma } from '@/lib/db/client';
import { runConfigHealthChecks } from '@/lib/config-health/run';
import { backfillMissingEmbeddings } from '@/lib/orchestration/chat/message-embedder';
import { getOrCreateDefaultKnowledgeBase } from '@/lib/orchestration/knowledge/document-manager';
import type { SwitchEmbedResult } from '@/lib/orchestration/knowledge/embedding-switch/embed';
import {
  cutOverEmbeddingSwitch,
  type CutoverGroup,
} from '@/lib/orchestration/knowledge/embedding-switch/cutover';
import { readEmbeddingSwitchRun } from '@/lib/orchestration/knowledge/embedding-switch/read';
import { runEmbeddingSwitchJob } from '@/lib/orchestration/knowledge/embedding-switch/reembed';
import { startEmbeddingSwitch } from '@/lib/orchestration/knowledge/embedding-switch/start';
import { EmbeddingSwitchError } from '@/lib/orchestration/knowledge/embedding-switch/types';
import { forgetOrgProviderPolicy } from '@/lib/orchestration/llm/org-provider-policy';
import { searchKnowledge } from '@/lib/orchestration/knowledge/search';
import { PLATFORM_JOBS } from '@/lib/orchestration/maintenance/platform-jobs';
import { invalidateOrchestrationSettingsCache } from '@/lib/orchestration/settings';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { isMultiTenant, runAsOrg, runAsSystem } from '@/lib/tenancy/context';
import { writeOrgProviderPolicy } from '@/lib/tenancy/org-settings';

const PREFIX = 'smoke-esc';
const stamp = Date.now().toString(36);
const PROVIDER_SLUG = `${PREFIX}-provider`;
const BASE_URL = 'http://127.0.0.1:9';
const TOPIC = 'lighthouse keeper rota';

const MODELS = {
  old: { slug: `${PREFIX}-1536`, modelId: `${PREFIX}-old-1536`, dimensions: 1536 },
  next: { slug: `${PREFIX}-768`, modelId: `${PREFIX}-new-768`, dimensions: 768 },
} as const;

let failures = 0;
function check(cond: boolean, msg: string): void {
  if (!cond) failures += 1;
  console.log(`  ${cond ? '✓' : '✗'} ${msg}`);
}

/** A deterministic unit vector for a text at a width. */
function fakeEmbedding(text: string, width: number): number[] {
  const v = new Array<number>(width).fill(0);
  for (let i = 0; i < text.length; i++) v[(text.charCodeAt(i) * 31 + i) % width] += 1;
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}
const literal = (v: number[]): string => `[${v.join(',')}]`;

/** Answer the smoke's provider: search queries, and the message backfill. */
let providerCalls = 0;
function interceptEmbeddings(): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(BASE_URL) && url.endsWith('/embeddings')) {
      providerCalls += 1;
      const raw = typeof init?.body === 'string' ? init.body : '{}';
      const body = JSON.parse(raw) as { input: string | string[]; model: string };
      const width = body.model === MODELS.next.modelId ? 768 : 1536;
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return Response.json({
        data: inputs.map((text, index) => ({ embedding: fakeEmbedding(text, width), index })),
        usage: { prompt_tokens: 3 },
      });
    }
    return real(input, init);
  };
  return () => {
    globalThis.fetch = real;
  };
}

/** The job's embed call: counts calls, refuses the poisoned text while told to. */
let stubCalls = 0;
const failing = { poison: true };
function stubEmbed(texts: string[], model: { dimensions: number }): Promise<SwitchEmbedResult> {
  stubCalls += 1;
  if (failing.poison && texts.some((t) => t.includes('POISON'))) {
    return Promise.reject(new Error('poison: the provider refused this text'));
  }
  return Promise.resolve({
    embeddings: texts.map((t) => fakeEmbedding(t, model.dimensions)),
    inputTokens: 3 * texts.length,
    ownKey: false,
    isLocal: true,
    providerType: 'openai-compatible',
  });
}

async function dbReachable(): Promise<boolean> {
  try {
    await runAsSystem('smoke: reachability', () => prisma.$queryRaw`SELECT 1`);
    return true;
  } catch {
    return false;
  }
}

/** Rows a run (this one, or a killed one) left, found by the prefix. */
async function sweep(): Promise<void> {
  await runAsSystem('smoke:embedding-switch-cutover sweep', async () => {
    await prisma.aiOrchestrationSettings.updateMany({
      where: { slug: 'global', activeEmbeddingModel: { slug: { startsWith: `${PREFIX}-` } } },
      data: { activeEmbeddingModelId: null },
    });
    const models = await prisma.aiProviderModel.findMany({
      where: { slug: { startsWith: `${PREFIX}-` } },
      select: { id: true },
    });
    const switches = await prisma.aiEmbeddingSwitch.findMany({
      where: { toProviderModelId: { in: models.map((m) => m.id) } },
      select: { id: true },
    });
    await prisma.aiEmbeddingSwitch.deleteMany({ where: { id: { in: switches.map((s) => s.id) } } });
    // Other documents' chunks the switch embedded: they held no vector before
    // (the smoke refuses to start otherwise), and hold none again.
    await prisma.$executeRaw`
      UPDATE ai_knowledge_chunk
         SET embedding = NULL, "embeddingModel" = NULL, "embeddingProvider" = NULL,
             "embeddingDimension" = NULL, "embeddedAt" = NULL
       WHERE "embeddingModel" LIKE ${`${PREFIX}-%`}
    `;
    await prisma.aiCostLog.deleteMany({ where: { model: { startsWith: `${PREFIX}-` } } });
    const orgs = await prisma.org.findMany({
      where: { slug: { startsWith: `${PREFIX}-` } },
      select: { id: true },
    });
    for (const org of orgs) await prisma.org.deleteMany({ where: { id: org.id } });
    await prisma.aiKnowledgeDocument.deleteMany({ where: { slug: { startsWith: `${PREFIX}-` } } });
    await prisma.aiProviderModel.deleteMany({ where: { slug: { startsWith: `${PREFIX}-` } } });
    await prisma.aiProviderConfig.deleteMany({ where: { slug: PROVIDER_SLUG } });
    await prisma.user.deleteMany({ where: { email: { startsWith: `${PREFIX}-` } } });
  });
  invalidateOrchestrationSettingsCache();
}

interface Fixture {
  userId: string;
  orgA: string;
  orgB: string;
  chunks: { a: string[]; b: string[]; none: string[] };
  /** Each org's documents: a search is held to them, so it reads the same rows whether or not the row policies are forced. */
  documents: { a: string[]; b: string[] };
  poisonDocumentId: string;
  messageId: string;
}

async function insertChunks(
  documentId: string,
  key: string,
  count: number,
  marker = ''
): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = `${PREFIX}-chunk-${key}-${i}-${stamp}`;
    const content = `${TOPIC} ${key} ${marker}${i}`;
    await prisma.$executeRawUnsafe(
      `INSERT INTO ai_knowledge_chunk (id, "chunkKey", "documentId", position, content, "chunkType",
         embedding, "embeddingModel", "embeddingProvider", "embeddingDimension", "orgId")
       VALUES ($1, $2, $3, $4, $5, 'section', $6::vector, $7, 'openai-compatible', 1536,
         (SELECT "orgId" FROM ai_knowledge_document WHERE id = $3))`,
      id,
      `${PREFIX}-${key}-${i}-${stamp}`,
      documentId,
      i,
      content,
      literal(fakeEmbedding(content, 1536)),
      MODELS.old.modelId
    );
    ids.push(id);
  }
  return ids;
}

async function document(knowledgeBaseId: string, key: string, orgId?: null): Promise<string> {
  const row = await prisma.aiKnowledgeDocument.create({
    data: {
      slug: `${PREFIX}-${key}-${stamp}`,
      name: `${PREFIX} ${key}`,
      fileName: `${key}.md`,
      fileHash: `${PREFIX}-${key}-${stamp}`,
      status: 'ready',
      scope: 'app',
      knowledgeBaseId,
      ...(orgId === null ? { orgId: null } : {}),
    },
    select: { id: true },
  });
  return row.id;
}

async function seed(): Promise<Fixture> {
  const user = await runAsSystem('smoke: user', () =>
    prisma.user.create({
      data: { name: `${PREFIX} admin`, email: `${PREFIX}-${stamp}@example.com` },
      select: { id: true },
    })
  );
  const provider = await runAsSystem('smoke: provider and models', async () => {
    const config = await prisma.aiProviderConfig.create({
      data: {
        name: `${PREFIX} local embeddings`,
        slug: PROVIDER_SLUG,
        providerType: 'openai-compatible',
        baseUrl: BASE_URL,
        isLocal: true,
        isActive: true,
      },
      select: { id: true },
    });
    for (const model of Object.values(MODELS)) {
      await prisma.aiProviderModel.create({
        data: {
          slug: model.slug,
          providerSlug: PROVIDER_SLUG,
          modelId: model.modelId,
          name: `${PREFIX} ${model.slug}`,
          description: 'smoke:embedding-switch-cutover fixture',
          capabilities: ['embedding'],
          tierRole: 'embedding',
          reasoningDepth: 'none',
          latency: 'fast',
          costEfficiency: 'very_high',
          contextLength: 'n_a',
          toolUse: 'none',
          bestRole: 'Embedding fixture for smoke:embedding-switch-cutover',
          dimensions: model.dimensions,
          isActive: true,
        },
      });
    }
    const pinned = await prisma.aiProviderModel.findUniqueOrThrow({
      where: { slug: MODELS.old.slug },
      select: { id: true },
    });
    await prisma.aiOrchestrationSettings.update({
      where: { slug: 'global' },
      data: { activeEmbeddingModelId: pinned.id },
    });
    return config;
  });
  invalidateOrchestrationSettingsCache();

  const makeOrg = async (label: string): Promise<string> => {
    const org = await prisma.org.create({
      data: { slug: `${PREFIX}-${label}-${stamp}`, name: `Smoke cut-over ${label.toUpperCase()}` },
      select: { id: true },
    });
    await writeOrgProviderPolicy(org.id, { approved: [provider.id] });
    forgetOrgProviderPolicy(org.id);
    return org.id;
  };
  // A first: the cut-over moves orgs oldest first.
  const orgA = await makeOrg('a');
  await new Promise((resolve) => setTimeout(resolve, 5));
  const orgB = await makeOrg('b');

  const documents: Fixture['documents'] = { a: [], b: [] };
  const a = await runAsOrg(orgA, async () => {
    const kb = await getOrCreateDefaultKnowledgeBase();
    documents.a.push(await document(kb, 'a-one'), await document(kb, 'a-two'));
    return [
      ...(await insertChunks(documents.a[0], 'a-one', 3)),
      ...(await insertChunks(documents.a[1], 'a-two', 2)),
    ];
  });
  let poisonDocumentId = '';
  const b = await runAsOrg(orgB, async () => {
    const kb = await getOrCreateDefaultKnowledgeBase();
    poisonDocumentId = await document(kb, 'b-poison');
    documents.b.push(await document(kb, 'b-one'), poisonDocumentId);
    return [
      ...(await insertChunks(documents.b[0], 'b-one', 3)),
      ...(await insertChunks(poisonDocumentId, 'b-poison', 2, 'POISON ')),
    ];
  });
  const installKb = await runAsOrg(INSTALL_ORG_ID, () => getOrCreateDefaultKnowledgeBase());
  const none = await runAsSystem('smoke: a document of no org', async () =>
    insertChunks(await document(installKb, 'none', null), 'none', 2)
  );

  // One assistant reply in A, embedded with the old model.
  const messageId = await runAsOrg(orgA, async () => {
    const agent = await prisma.aiAgent.create({
      data: {
        name: `${PREFIX} agent`,
        slug: `${PREFIX}-agent`,
        description: 'smoke fixture',
        systemInstructions: 'smoke fixture',
        model: '',
        provider: 'anthropic',
        visibility: 'invite_only',
      },
      select: { id: true },
    });
    const conversation = await prisma.aiConversation.create({
      data: { title: `${PREFIX} conversation`, userId: user.id, agentId: agent.id },
      select: { id: true },
    });
    const message = await prisma.aiMessage.create({
      data: {
        conversationId: conversation.id,
        role: 'assistant',
        content: `${TOPIC}: the keeper changes at dawn and at dusk.`,
      },
      select: { id: true },
    });
    await prisma.$executeRawUnsafe(
      `INSERT INTO ai_message_embedding (id, "messageId", embedding, "embeddingModel",
         "embeddingProvider", "embeddingDimension", "orgId")
       VALUES ($1, $2, $3::vector, $4, 'openai-compatible', 1536,
         (SELECT "orgId" FROM ai_message WHERE id = $2))`,
      `${PREFIX}-me-${stamp}`,
      message.id,
      literal(fakeEmbedding('old', 1536)),
      MODELS.old.modelId
    );
    return message.id;
  });

  return {
    userId: user.id,
    orgA,
    orgB,
    chunks: { a, b, none },
    documents,
    poisonDocumentId,
    messageId,
  };
}

interface Found {
  ids: string[];
  models: string[];
}

let fixture: Fixture | null = null;

/** The org's search, held to its own documents (see `Fixture.documents`). */
async function search(orgId: string): Promise<Found> {
  if (!fixture) throw new Error('no fixture');
  const documentIds = orgId === fixture.orgA ? fixture.documents.a : fixture.documents.b;
  const results = await runAsOrg(orgId, () => searchKnowledge(TOPIC, { documentIds }, 100, 2));
  return {
    ids: results.map((r) => r.chunk.id).sort(),
    models: [...new Set(results.map((r) => r.chunk.embeddingModel ?? 'none'))],
  };
}

/** The smoke's chunks of each model, read off the rows. */
async function countByModel(ids: string[]): Promise<Record<string, number>> {
  const rows = await runAsSystem('smoke: chunks by model', () =>
    prisma.aiKnowledgeChunk.groupBy({
      by: ['embeddingModel'],
      where: { id: { in: ids } },
      _count: { _all: true },
    })
  );
  return Object.fromEntries(rows.map((r) => [r.embeddingModel ?? 'none', r._count._all]));
}

async function refusal(fn: () => Promise<unknown>): Promise<EmbeddingSwitchError | null> {
  try {
    await fn();
    return null;
  } catch (err) {
    return err instanceof EmbeddingSwitchError ? err : null;
  }
}

const asAdmin = <T>(fn: () => Promise<T>): Promise<T> => runAsOrg(INSTALL_ORG_ID, fn);
const runJob = () =>
  runAsSystem('smoke: the embeddingSwitch job', () => runEmbeddingSwitchJob({ embed: stubEmbed }));
const sideRows = (switchId: string) =>
  runAsSystem('smoke: side rows', () =>
    prisma.aiKnowledgeChunkSwitchVector.count({ where: { switchId } })
  );
const activeModelSlug = async (): Promise<string | null> =>
  runAsSystem('smoke: active model', async () => {
    const settings = await prisma.aiOrchestrationSettings.findUnique({
      where: { slug: 'global' },
      select: { activeEmbeddingModel: { select: { slug: true } } },
    });
    return settings?.activeEmbeddingModel?.slug ?? null;
  });

class StopBetweenOrgs extends Error {}

async function main(): Promise<void> {
  if (!isMultiTenant()) {
    console.error('✗ smoke:embedding-switch-cutover needs TENANCY_MODE=multi');
    process.exit(1);
  }
  if (!(await dbReachable())) {
    console.log('– no database reachable; skipped');
    return;
  }
  await sweep();
  const refuse = await runAsSystem('smoke: what the install holds', async () => ({
    pin: (
      await prisma.aiOrchestrationSettings.findUnique({
        where: { slug: 'global' },
        select: { activeEmbeddingModelId: true },
      })
    )?.activeEmbeddingModelId,
    running: await prisma.aiEmbeddingSwitch.findFirst({
      where: { state: { in: ['embedding', 'ready', 'switching'] } },
      select: { id: true },
    }),
    vectors:
      (await prisma.aiKnowledgeChunk.count({ where: { embeddingModel: { not: null } } })) +
      (await prisma.aiMessageEmbedding.count()),
  }));
  if (refuse.pin || refuse.running || refuse.vectors > 0) {
    console.error(
      '✗ the install has an embedding model pinned, a switch running, or vectors of its own; ' +
        'a cut-over moves every org, so this smoke runs only on a database without them'
    );
    process.exit(1);
  }

  const restoreFetch = interceptEmbeddings();
  try {
    const fx = await seed();
    fixture = fx;
    const ours = [...fx.chunks.a, ...fx.chunks.b, ...fx.chunks.none];
    const baseline = { a: await search(fx.orgA), b: await search(fx.orgB) };
    check(
      baseline.a.ids.length === fx.chunks.a.length && baseline.b.ids.length === fx.chunks.b.length,
      `before the switch, A's search finds its ${baseline.a.ids.length} chunks and B's its ${baseline.b.ids.length}`
    );

    const run = await asAdmin(() =>
      startEmbeddingSwitch(
        { modelId: MODELS.next.modelId, provider: PROVIDER_SLUG },
        { userId: fx.userId }
      )
    );

    console.log('\n[7] Not ready');
    const early = await refusal(() =>
      asAdmin(() => cutOverEmbeddingSwitch({ acceptUnfinished: true }))
    );
    check(
      early?.code === 'SWITCH_NOT_READY' && early.status === 409,
      `while re-embedding, the cut-over answers 409 SWITCH_NOT_READY (${early?.code})`
    );

    await runJob();
    const ready = await asAdmin(() => readEmbeddingSwitchRun(run.id));
    check(
      ready?.state === 'ready' && ready.failedDocuments === 1,
      `the switch is ready with the poisoned document failed (${ready?.state}, ${ready?.failedDocuments})`
    );

    console.log('\n[3] Unfinished, not accepted');
    const sideBefore = await sideRows(run.id);
    const modelsBefore = await countByModel(ours);
    const unfinished = await refusal(() =>
      asAdmin(() => cutOverEmbeddingSwitch({ acceptUnfinished: false }))
    );
    check(
      unfinished?.code === 'DOCUMENTS_UNFINISHED' &&
        unfinished.status === 422 &&
        unfinished.details?.unfinishedDocuments === 1,
      `answers 422 DOCUMENTS_UNFINISHED with 1 unfinished document (${JSON.stringify(unfinished?.details)})`
    );
    const after422 = await asAdmin(() => readEmbeddingSwitchRun(run.id));
    check(
      after422?.state === 'ready' &&
        (await sideRows(run.id)) === sideBefore &&
        JSON.stringify(await countByModel(ours)) === JSON.stringify(modelsBefore) &&
        (await activeModelSlug()) === MODELS.old.slug,
      'and changes nothing: still ready, the same side rows, the same vectors, the same model'
    );

    console.log('\n[1] Between org A’s move and org B’s');
    const stubBefore = stubCalls;
    const providerBefore = providerCalls;
    let searchesInStop = 0;
    let stopped = false;
    const stopAfterA = async (group: CutoverGroup, moved: boolean): Promise<void> => {
      if (group.orgId !== fx.orgA || !moved) return;
      const a = await search(fx.orgA);
      const b = await search(fx.orgB);
      searchesInStop += 2;
      check(
        a.ids.length > 0 && a.models.length === 1 && a.models[0] === MODELS.next.modelId,
        `A answers from the new model only (${a.ids.length} results, models ${a.models.join(',')})`
      );
      check(
        b.ids.length > 0 && b.models.length === 1 && b.models[0] === MODELS.old.modelId,
        `B answers from the old model only (${b.ids.length} results, models ${b.models.join(',')})`
      );
      stopped = true;
      throw new StopBetweenOrgs('stopped between A and B');
    };
    let threw: unknown = null;
    try {
      await asAdmin(() =>
        cutOverEmbeddingSwitch({ acceptUnfinished: true }, { afterGroup: stopAfterA })
      );
    } catch (err) {
      threw = err;
    }
    check(stopped && threw instanceof StopBetweenOrgs, 'the cut-over stopped between the two orgs');
    const mid = await asAdmin(() => readEmbeddingSwitchRun(run.id));
    const aModelsMid = await countByModel(fx.chunks.a);
    check(mid?.state === 'switching', `the switch is still switching (${mid?.state})`);

    console.log('\n[4] Run again: finishes, moving no org twice');
    const done = await asAdmin(() => cutOverEmbeddingSwitch({ acceptUnfinished: true }));
    check(done.state === 'done' && done.switchedAt !== null, `the Run is done (${done.state})`);
    const aModelsAfter = await countByModel(fx.chunks.a);
    check(
      JSON.stringify(aModelsAfter) === JSON.stringify(aModelsMid) &&
        aModelsAfter[MODELS.next.modelId] === fx.chunks.a.length,
      `A's ${fx.chunks.a.length} chunks keep their new vectors: not moved twice (${JSON.stringify(aModelsAfter)})`
    );
    const all = await countByModel(ours);
    check(
      all[MODELS.next.modelId] === ours.length - 2 && all.none === 2 && !all[MODELS.old.modelId],
      `rows by model: ${ours.length - 2} new, 2 with none (the failed document), 0 old (${JSON.stringify(all)})`
    );
    check(
      stubCalls === stubBefore && providerCalls - providerBefore === searchesInStop,
      `the cut-over made no embed call (job stub ${stubCalls - stubBefore}, provider ${providerCalls - providerBefore - searchesInStop} beyond the ${searchesInStop} searches)`
    );

    console.log('\n[2] After the cut-over');
    const after = { a: await search(fx.orgA), b: await search(fx.orgB) };
    check(
      JSON.stringify(after.a.ids) === JSON.stringify(baseline.a.ids) &&
        after.a.models.join() === MODELS.next.modelId,
      `A's search returns the same ${after.a.ids.length} chunk ids as before, from the new model`
    );
    const bWithout = baseline.b.ids.filter((id) => !id.includes('b-poison'));
    check(
      JSON.stringify(after.b.ids) === JSON.stringify(bWithout) &&
        after.b.models.join() === MODELS.next.modelId,
      `B's search returns the same ids as before less the failed document's 2 (${after.b.ids.length} of ${baseline.b.ids.length}), from the new model`
    );
    check(
      (await activeModelSlug()) === MODELS.next.slug,
      'the active embedding model is the new one'
    );
    check((await sideRows(run.id)) === 0, 'no side row remains');
    const oldLeft = await runAsSystem('smoke: old vectors left', () =>
      prisma.aiKnowledgeChunk.count({ where: { embeddingModel: MODELS.old.modelId } })
    );
    check(oldLeft === 0, `no chunk of any org holds a vector of the old model (${oldLeft})`);

    console.log('\n[3] The failed document, after the switch');
    const poison = await runAsSystem('smoke: the poisoned document', async () => ({
      document: await prisma.aiKnowledgeDocument.findUnique({
        where: { id: fx.poisonDocumentId },
        select: { id: true },
      }),
      models: await countByModel(fx.chunks.b.filter((id) => id.includes('b-poison'))),
    }));
    check(
      poison.document !== null && poison.models.none === 2,
      `its row is still there and its 2 chunks have no vector (${JSON.stringify(poison.models)})`
    );
    check(done.failedDocuments === 1, `the Run still lists it as failed (${done.failedDocuments})`);
    failing.poison = false;
    const later = await runJob();
    const healed = await countByModel(fx.chunks.b.filter((id) => id.includes('b-poison')));
    check(
      later.embedded === 2 && healed[MODELS.next.modelId] === 2,
      `a later job run gives them vectors of the new model (${later.embedded} embedded, ${JSON.stringify(healed)})`
    );
    const cleared = await asAdmin(() => readEmbeddingSwitchRun(run.id));
    check(cleared?.failedDocuments === 0, 'and its failure record goes');
    const bFull = await search(fx.orgB);
    check(
      JSON.stringify(bFull.ids) === JSON.stringify(baseline.b.ids),
      "B's search returns every id it had before the switch"
    );

    console.log('\n[5] Messages');
    const backfill = PLATFORM_JOBS.find((job) => job.name === 'embeddingBackfill');
    if (!backfill) throw new Error('the embeddingBackfill job is not registered');
    const outcome = await backfill.run([fx.orgA]);
    const message = await runAsOrg(fx.orgA, () =>
      prisma.aiMessageEmbedding.findMany({
        where: { messageId: fx.messageId },
        select: { embeddingModel: true, embeddingDimension: true },
      })
    );
    check(
      JSON.stringify(outcome.result).includes('"removedOld":1'),
      `the backfill job removed A's old message vector (${JSON.stringify(outcome.result)})`
    );
    check(
      message.length === 1 &&
        message[0].embeddingModel === MODELS.next.modelId &&
        message[0].embeddingDimension === 768,
      `and embedded the message again with the new model (${JSON.stringify(message)})`
    );
    const oldMessages = await runAsSystem('smoke: old message vectors', () =>
      prisma.aiMessageEmbedding.count({ where: { embeddingModel: MODELS.old.modelId } })
    );
    check(oldMessages === 0, `no message vector of the old model is left (${oldMessages})`);
    const again = await runAsOrg(fx.orgA, () => backfillMissingEmbeddings());
    check(again.processed === 0, 'a further backfill finds nothing to do');

    console.log('\n[8] Config health');
    /** The mixed-store item of the report an admin sees: met (true), unmet (false). */
    const mixedStoreMet = async (): Promise<boolean | undefined> => {
      const report = await asAdmin(() => runConfigHealthChecks());
      const item = report.checks.find((c) => c.key === 'embedding_vectors_of_another_model');
      if (!item || item.failed)
        throw new Error('the mixed-store check is missing or could not run');
      return item.present;
    };
    check((await mixedStoreMet()) === true, 'after the switch, the mixed-store check is silent');
    await runAsOrg(fx.orgA, () =>
      prisma.$executeRawUnsafe(
        `UPDATE ai_knowledge_chunk
            SET embedding = $2::vector, "embeddingModel" = $3, "embeddingDimension" = 1536
          WHERE id = $1`,
        fx.chunks.a[0],
        literal(fakeEmbedding('stray', 1536)),
        MODELS.old.modelId
      )
    );
    check(
      (await mixedStoreMet()) === false,
      'with a chunk of the old model stored and no switch running, it names the state'
    );
  } finally {
    restoreFetch();
    await sweep();
  }

  if (failures > 0) {
    console.error(`\n✗ ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\n✓ smoke:embedding-switch-cutover passed');
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    void prisma.$disconnect();
  });
