/**
 * Smoke: vector columns of any width, and search by model (§132 t-1251).
 *
 * The unit suite mocks Prisma, so nothing there runs a vector query, a cast,
 * a partial index or the CHECK the migration added. This runs them all on the
 * real database (`npm run smoke:embedding-widths`; CI's `smoke` job runs it
 * after the drift check):
 *
 *   [1] Chunks and message embeddings of four models sit in the same columns
 *       for one org: 768, 1024, and two models of 1536. Knowledge search and
 *       conversation search, run with each model in use in turn, return every
 *       row of that model and none of another — the same-width pair included
 *       (the case the width-only guard passed). A legacy chunk with no
 *       recorded model is returned to the 1536-wide models only.
 *   [2] A model of a width with no index (512) is refused by both searches with
 *       a message naming the width and the recipe, and the query is never
 *       embedded.
 *   [3] The CHECK refuses a row whose recorded width is not its vector's.
 *   [4] `EXPLAIN` of the statements both searches run, over `SMOKE_EW_ROWS`
 *       rows per width (default 500): conversation search uses the partial
 *       index of its width at 768, 1024 and 1536, and a plain-distance order on
 *       the knowledge table uses the knowledge index of each width. By default
 *       the plans are made with sequential scans and sorts disabled, which proves each
 *       index can serve its statement; `SMOKE_EW_NATURAL=1 SMOKE_EW_ROWS=6000`
 *       proves the planner chooses it unprompted.
 *       Knowledge search itself orders by distance plus a keyword boost, which
 *       no HNSW index can serve: its plan is printed, not asserted (a recorded
 *       call on t-1251). The plans are printed in full for the PR.
 *
 * The run pins its own local embedding models (a provider on 127.0.0.1:9 that
 * this script answers itself) and refuses to start while the install has a pin
 * of its own, so it never changes an operator's choice. Every row it makes
 * carries the `smoke-ew` prefix and is deleted at the end, and at the start of
 * the next run should this one be killed.
 *
 * Run with: npm run smoke:embedding-widths
 */
import { Client } from 'pg';
import { prisma } from '@/lib/db/client';
import { searchConversationEmbeddings } from '@/lib/orchestration/chat/conversation-semantic-search';
import { getOrCreateDefaultKnowledgeBase } from '@/lib/orchestration/knowledge/document-manager';
import {
  assertSearchableEmbeddingModel,
  embeddingIndexName,
  embeddingSearchSql,
  EmbeddingWidthNotIndexedError,
} from '@/lib/orchestration/knowledge/embedding-dimensions';
import { searchKnowledge } from '@/lib/orchestration/knowledge/search';
import { runAsOrg, runAsSystem } from '@/lib/tenancy/context';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';

const PREFIX = 'smoke-ew';
const stamp = Date.now();
const PROVIDER_SLUG = `${PREFIX}-provider`;
const BASE_URL = 'http://127.0.0.1:9';
const FILLER_ROWS = Number.parseInt(process.env.SMOKE_EW_ROWS ?? '500', 10);
/**
 * Whether [4] asks the planner's own choice. Off (the default, and CI), it
 * plans with sequential scans and sorts disabled: that proves the index's expression and
 * predicate match the statement, in seconds. On, it proves the planner picks
 * the index unprompted, which needs enough rows to be worth it — 6000 per
 * width did on pgvector 0.6.0 (about six minutes, nearly all of it inserting
 * the rows); 2000 did not reliably.
 */
const NATURAL = process.env.SMOKE_EW_NATURAL === '1';

/** The models the run pins, by key. `w512` has no index on purpose. */
const MODELS = {
  w768: { modelId: `${PREFIX}-768`, dimensions: 768 },
  w1024: { modelId: `${PREFIX}-1024`, dimensions: 1024 },
  w1536: { modelId: `${PREFIX}-1536`, dimensions: 1536 },
  w1536b: { modelId: `${PREFIX}-1536-b`, dimensions: 1536 },
  w512: { modelId: `${PREFIX}-512`, dimensions: 512 },
} as const;
type ModelKey = keyof typeof MODELS;
const INDEXED: ModelKey[] = ['w768', 'w1024', 'w1536', 'w1536b'];
const TOPIC = 'tidal energy storage';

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

/** Answer the run's own provider; count every embedding request it gets. */
let embedCalls = 0;
function interceptEmbeddings(): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(BASE_URL) && url.endsWith('/embeddings')) {
      embedCalls += 1;
      const raw = typeof init?.body === 'string' ? init.body : '{}';
      const body = JSON.parse(raw) as { input: string | string[]; model: string };
      const model = Object.values(MODELS).find((m) => m.modelId === body.model);
      const width = model?.dimensions ?? 1536;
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

/** Rows a run (this one, or a killed one) left, all found by the prefix. */
async function sweep(): Promise<void> {
  await runAsSystem('smoke: embedding widths sweep', async () => {
    await prisma.aiOrchestrationSettings.updateMany({
      where: { slug: 'global', activeEmbeddingModel: { slug: { startsWith: `${PREFIX}-` } } },
      data: { activeEmbeddingModelId: null },
    });
    await prisma.aiKnowledgeDocument.deleteMany({ where: { slug: { startsWith: `${PREFIX}-` } } });
    await prisma.aiConversation.deleteMany({ where: { title: { startsWith: `${PREFIX} ` } } });
    await prisma.aiCostLog.deleteMany({ where: { model: { startsWith: `${PREFIX}-` } } });
    await prisma.aiProviderModel.deleteMany({ where: { slug: { startsWith: `${PREFIX}-` } } });
    await prisma.aiProviderConfig.deleteMany({ where: { slug: PROVIDER_SLUG } });
    await prisma.user.deleteMany({ where: { email: { startsWith: `${PREFIX}-` } } });
  });
}

async function pin(key: ModelKey): Promise<void> {
  await runAsSystem('smoke: pin', async () => {
    const row = await prisma.aiProviderModel.findFirstOrThrow({
      where: { slug: `${PREFIX}-${key}` },
      select: { id: true },
    });
    await prisma.aiOrchestrationSettings.update({
      where: { slug: 'global' },
      data: { activeEmbeddingModelId: row.id },
    });
  });
}

interface Fixture {
  userId: string;
  documentId: string;
  conversationId: string;
  legacyChunkId: string;
}

async function seed(): Promise<Fixture> {
  const user = await runAsSystem('smoke: user', () =>
    prisma.user.create({
      data: { name: `${PREFIX} owner`, email: `${PREFIX}-${stamp}@example.com` },
      select: { id: true },
    })
  );
  await runAsSystem('smoke: provider', async () => {
    await prisma.aiProviderConfig.create({
      data: {
        name: `${PREFIX} local embeddings`,
        slug: PROVIDER_SLUG,
        providerType: 'openai-compatible',
        baseUrl: BASE_URL,
        isLocal: true,
        isActive: true,
      },
    });
    for (const [key, model] of Object.entries(MODELS)) {
      await prisma.aiProviderModel.create({
        data: {
          slug: `${PREFIX}-${key}`,
          providerSlug: PROVIDER_SLUG,
          modelId: model.modelId,
          name: `${PREFIX} ${model.modelId}`,
          description: 'smoke:embedding-widths — the run pins it, then deletes it',
          capabilities: ['embedding'],
          tierRole: 'embedding',
          reasoningDepth: 'none',
          latency: 'fast',
          costEfficiency: 'very_high',
          contextLength: 'n_a',
          toolUse: 'none',
          bestRole: 'Embedding fixture for smoke:embedding-widths',
          dimensions: model.dimensions,
          isActive: true,
        },
      });
    }
  });

  return runAsOrg(INSTALL_ORG_ID, async () => {
    const kbId = await getOrCreateDefaultKnowledgeBase();
    const document = await prisma.aiKnowledgeDocument.create({
      data: {
        slug: `${PREFIX}-doc-${stamp}`,
        name: `${PREFIX} doc`,
        fileName: 'widths.md',
        fileHash: `${PREFIX}-hash-${stamp}`,
        status: 'ready',
        scope: 'app',
        chunkCount: 0,
        knowledgeBaseId: kbId,
        uploadedBy: user.id,
      },
      select: { id: true },
    });
    const agent = await prisma.aiAgent.findFirstOrThrow({ select: { id: true } });
    const conversation = await prisma.aiConversation.create({
      data: { title: `${PREFIX} conversation`, userId: user.id, agentId: agent.id },
      select: { id: true },
    });

    // Three chunks and two message embeddings per indexed model, all of the
    // same text, so every row is at distance 0 from the query: only the model
    // filter decides what comes back.
    for (const key of INDEXED) {
      const model = MODELS[key];
      for (let i = 0; i < 3; i++) {
        await insertChunk(document.id, `${key}-${i}`, model.modelId, model.dimensions);
      }
      for (let i = 0; i < 2; i++) {
        const message = await prisma.aiMessage.create({
          data: { conversationId: conversation.id, role: 'assistant', content: `${key} ${i}` },
          select: { id: true },
        });
        await prisma.$executeRawUnsafe(
          `INSERT INTO ai_message_embedding (id, "messageId", embedding, "embeddingModel",
             "embeddingProvider", "embeddingDimension", "orgId")
           VALUES ($1, $2, $3::vector, $4, 'openai-compatible', $5,
             (SELECT "orgId" FROM ai_message WHERE id = $2))`,
          `${PREFIX}-${message.id}`,
          message.id,
          literal(fakeEmbedding(TOPIC, model.dimensions)),
          model.modelId,
          model.dimensions
        );
      }
    }
    // A chunk from before the model was recorded: 1536 wide, no model.
    const legacyChunkId = await insertChunk(document.id, 'legacy', null, 1536);
    return {
      userId: user.id,
      documentId: document.id,
      conversationId: conversation.id,
      legacyChunkId,
    };
  });
}

async function insertChunk(
  documentId: string,
  key: string,
  modelId: string | null,
  width: number
): Promise<string> {
  const id = `${PREFIX}-chunk-${key}-${stamp}`;
  await prisma.$executeRawUnsafe(
    `INSERT INTO ai_knowledge_chunk (id, "chunkKey", "documentId", content, "chunkType",
       embedding, "embeddingModel", "embeddingDimension", "orgId")
     VALUES ($1, $2, $3, $4, 'section', $5::vector, $6, $7,
       (SELECT "orgId" FROM ai_knowledge_document WHERE id = $3))`,
    id,
    `${PREFIX}-${key}-${stamp}`,
    documentId,
    `${TOPIC} (${key})`,
    literal(fakeEmbedding(TOPIC, width)),
    modelId,
    width
  );
  return id;
}

/** Which model each returned chunk id belongs to, by its key. */
function chunkModels(ids: string[]): string[] {
  return [...new Set(ids.map((id) => id.replace(`${PREFIX}-chunk-`, '').split('-')[0]))].sort();
}

async function sectionModelFilter(fx: Fixture): Promise<void> {
  console.log('[1] each search returns only rows of the model in use');
  for (const key of INDEXED) {
    const model = MODELS[key];
    await pin(key);
    const knowledge = await runAsOrg(INSTALL_ORG_ID, () =>
      searchKnowledge(TOPIC, { documentId: fx.documentId }, 50, 2)
    );
    const ids = knowledge.map((r) => r.chunk.id);
    const expected = model.dimensions === 1536 ? [key, 'legacy'].sort() : [key];
    check(
      knowledge.filter((r) => r.chunk.embeddingModel === model.modelId).length === 3,
      `knowledge search with ${model.modelId} in use returns its 3 chunks`
    );
    check(
      JSON.stringify(chunkModels(ids)) === JSON.stringify(expected),
      `knowledge search with ${model.modelId} in use returns no other model's chunk (got ${chunkModels(ids).join(', ')})`
    );

    const messages = await runAsOrg(INSTALL_ORG_ID, () =>
      searchConversationEmbeddings({
        embedding: fakeEmbedding(TOPIC, model.dimensions),
        model,
        threshold: 2,
        limit: 50,
        callerUserId: fx.userId,
        includeOwnerless: false,
      })
    );
    const contents = [...new Set(messages.map((m) => m.messageContent.split(' ')[0]))];
    check(
      messages.length === 2,
      `conversation search with ${model.modelId} returns its 2 messages (${messages.length})`
    );
    check(
      contents.length === 1 && contents[0] === key,
      `conversation search with ${model.modelId} returns no other model's message (got ${contents.join(', ')})`
    );
  }
}

async function sectionRefusal(fx: Fixture): Promise<void> {
  console.log('[2] a width with no index is refused, before the query is embedded');
  await pin('w512');
  const before = embedCalls;
  let refusal: unknown = null;
  try {
    await runAsOrg(INSTALL_ORG_ID, () => searchKnowledge(TOPIC, undefined, 10, 2));
  } catch (err) {
    refusal = err;
  }
  check(refusal instanceof EmbeddingWidthNotIndexedError, 'knowledge search refuses the model');
  const message = refusal instanceof Error ? refusal.message : '';
  check(
    message.includes('512-dimension') && message.includes('Adding an index for another width'),
    `the message names the width and the recipe: "${message}"`
  );
  check(embedCalls === before, 'the query was not embedded');

  let convRefusal: unknown = null;
  try {
    await runAsOrg(INSTALL_ORG_ID, () =>
      searchConversationEmbeddings({
        embedding: fakeEmbedding(TOPIC, 512),
        model: MODELS.w512,
        threshold: 2,
        limit: 10,
        callerUserId: fx.userId,
        includeOwnerless: false,
      })
    );
  } catch (err) {
    convRefusal = err;
  }
  check(
    convRefusal instanceof EmbeddingWidthNotIndexedError,
    'conversation search refuses the model'
  );
}

async function sectionCheckConstraint(fx: Fixture): Promise<void> {
  console.log("[3] a row whose recorded width is not its vector's is refused");
  let error = '';
  try {
    await runAsOrg(INSTALL_ORG_ID, () =>
      prisma.$executeRawUnsafe(
        `INSERT INTO ai_knowledge_chunk (id, "chunkKey", "documentId", content, "chunkType",
           embedding, "embeddingDimension", "orgId")
         VALUES ($1, $1, $2, 'mismatch', 'section', $3::vector, 768,
           (SELECT "orgId" FROM ai_knowledge_document WHERE id = $2))`,
        `${PREFIX}-chunk-mismatch-${stamp}`,
        fx.documentId,
        literal(fakeEmbedding(TOPIC, 1536))
      )
    );
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  check(
    error.includes('ai_knowledge_chunk_embedding_dimension_matches'),
    'a 1536-wide vector recorded as 768 is refused by the CHECK'
  );
}

/** Insert `n` random rows per indexed width on both tables, then ANALYZE. */
async function seedFiller(fx: Fixture, n: number): Promise<void> {
  for (const width of [768, 1024, 1536]) {
    const model = `${PREFIX}-${width}`;
    await runAsOrg(INSTALL_ORG_ID, async () => {
      await prisma.$executeRawUnsafe(
        `INSERT INTO ai_knowledge_chunk (id, "chunkKey", "documentId", content, "chunkType",
           embedding, "embeddingModel", "embeddingDimension", "orgId")
         SELECT $1 || g, $1 || g, $2, 'filler', 'section',
           (SELECT array_agg(random())::real[] FROM generate_series(1, ${width}) WHERE g > 0)::vector,
           $3, ${width}, (SELECT "orgId" FROM ai_knowledge_document WHERE id = $2)
         FROM generate_series(1, $4::int) g`,
        `${PREFIX}-fill-${width}-${stamp}-`,
        fx.documentId,
        model,
        n
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO ai_message (id, "conversationId", role, content, "orgId", "createdAt")
         SELECT $1 || g, $2, 'assistant', 'filler',
           (SELECT "orgId" FROM ai_conversation WHERE id = $2), now()
         FROM generate_series(1, $3::int) g`,
        `${PREFIX}-fill-${width}-${stamp}-`,
        fx.conversationId,
        n
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO ai_message_embedding (id, "messageId", embedding, "embeddingModel",
           "embeddingDimension", "orgId")
         SELECT m.id, m.id,
           (SELECT array_agg(random())::real[] FROM generate_series(1, ${width}) WHERE m.id IS NOT NULL)::vector,
           $2, ${width}, m."orgId"
         FROM ai_message m WHERE m.id LIKE $1 || '%'`,
        `${PREFIX}-fill-${width}-${stamp}-`,
        model
      );
    });
  }
  try {
    await runAsSystem('smoke: analyze', async () => {
      await prisma.$executeRawUnsafe('ANALYZE ai_knowledge_chunk');
      await prisma.$executeRawUnsafe('ANALYZE ai_message_embedding');
    });
  } catch (err) {
    console.log(`  (ANALYZE not run: ${err instanceof Error ? err.message : String(err)})`);
  }
}

interface Captured {
  sql: string;
  params: unknown[];
}

/** Run `fn`, recording the raw statements it sends instead of nothing. */
async function capture(fn: () => Promise<unknown>): Promise<Captured[]> {
  const captured: Captured[] = [];
  const client = prisma as unknown as {
    $queryRawUnsafe: (sql: string, ...params: unknown[]) => Promise<unknown>;
  };
  const original = client.$queryRawUnsafe.bind(prisma);
  client.$queryRawUnsafe = (sql: string, ...params: unknown[]) => {
    captured.push({ sql, params });
    return original(sql, ...params);
  };
  try {
    await fn();
  } finally {
    client.$queryRawUnsafe = original;
  }
  return captured;
}

/**
 * `EXPLAIN` a statement on a connection of its own, so the planner settings
 * hold for it (the app client may run each raw statement in a transaction of
 * its own). Plans only; nothing is executed.
 */
async function explain(statement: Captured): Promise<string> {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    if (!NATURAL) {
      // Off, the planner takes any plan that orders by the distance without a
      // sort: only an index on the statement's expression and predicate is
      // one, so its use proves the two match. (Sequential scans alone off, it
      // took a b-tree on another column and sorted.)
      await client.query('SET enable_seqscan = off');
      await client.query('SET enable_sort = off');
    }
    const result = await client.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN ${statement.sql}`,
      statement.params
    );
    // The query vector is printed inline in the plan; elide it.
    return result.rows.map((r) => r['QUERY PLAN'].replace(/'\[[^\]]{40,}\]'/g, "'[…]'")).join('\n');
  } finally {
    await client.end();
  }
}

async function sectionExplain(fx: Fixture): Promise<void> {
  console.log(
    `[4] EXPLAIN with ${FILLER_ROWS} rows per width on both tables, ` +
      (NATURAL ? "the planner's own choice" : 'sequential scans and sorts disabled')
  );
  await seedFiller(fx, FILLER_ROWS);
  for (const key of ['w768', 'w1024', 'w1536'] as const) {
    const model = MODELS[key];
    const width = model.dimensions;
    await pin(key);

    const conv = await capture(() =>
      runAsOrg(INSTALL_ORG_ID, () =>
        searchConversationEmbeddings({
          embedding: fakeEmbedding(TOPIC, width),
          model,
          threshold: 2,
          limit: 10,
          callerUserId: fx.userId,
          includeOwnerless: false,
        })
      )
    );
    const convPlan = await explain(conv[conv.length - 1]);
    console.log(`\n--- conversation search, ${width} ---\n${convPlan}\n`);
    check(
      convPlan.includes(`Index Scan using ${embeddingIndexName('message', width)}`),
      `conversation search at ${width} uses ${embeddingIndexName('message', width)}`
    );

    const knowledge = await capture(() =>
      runAsOrg(INSTALL_ORG_ID, () => searchKnowledge(TOPIC, undefined, 10, 2))
    );
    const knowledgeStatement = knowledge.find((c) => c.sql.includes('FROM ai_knowledge_chunk c'));
    if (knowledgeStatement) {
      const plan = await explain(knowledgeStatement);
      console.log(`--- knowledge search (vector-only ranking), ${width} ---\n${plan}\n`);
    } else {
      check(false, `knowledge search at ${width} ran its query`);
    }

    // The knowledge index serves the plain-distance order by the same fragment.
    const target = await runAsOrg(INSTALL_ORG_ID, () => assertSearchableEmbeddingModel(model));
    const vector = embeddingSearchSql(target, { alias: 'c', queryParam: '$1', modelParam: '$2' });
    const plain = await explain({
      sql: `SELECT c.id FROM ai_knowledge_chunk c WHERE ${vector.where} ORDER BY ${vector.distance} LIMIT 10`,
      params: [literal(fakeEmbedding(TOPIC, width)), model.modelId],
    });
    console.log(`--- knowledge table, plain distance order, ${width} ---\n${plain}\n`);
    check(
      plain.includes(`Index Scan using ${embeddingIndexName('knowledge', width)}`),
      `the plain-distance order on the knowledge table at ${width} uses ${embeddingIndexName('knowledge', width)}`
    );
  }
}

async function main(): Promise<void> {
  try {
    await runAsSystem('smoke: reachability', () => prisma.$queryRaw`SELECT 1`);
  } catch {
    console.error('✗ database not reachable — set DATABASE_URL');
    process.exit(1);
  }
  await sweep();
  const operatorPin = await runAsSystem('smoke: read the pin', () =>
    prisma.aiOrchestrationSettings.findUnique({
      where: { slug: 'global' },
      select: { activeEmbeddingModelId: true },
    })
  );
  if (operatorPin?.activeEmbeddingModelId) {
    console.error(
      `✗ the install pins an embedding model (${operatorPin.activeEmbeddingModelId}); this smoke pins its own models and will not change yours. Run it on a database with no pin.`
    );
    process.exit(1);
  }

  const restoreFetch = interceptEmbeddings();
  try {
    const fx = await seed();
    await sectionModelFilter(fx);
    await sectionRefusal(fx);
    await sectionCheckConstraint(fx);
    await sectionExplain(fx);
  } finally {
    restoreFetch();
    await sweep();
  }

  if (failures > 0) {
    console.error(`\n✗ ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\n✓ embedding widths smoke passed');
}

main()
  .catch((err: unknown) => {
    console.error('✗ embedding widths smoke crashed', err);
    process.exit(1);
  })
  .finally(() => {
    void prisma.$disconnect();
  });
