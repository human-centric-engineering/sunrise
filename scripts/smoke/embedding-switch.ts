/**
 * Smoke: the embedding model switch, start to cancel, on the real database
 * (§132 t-1252).
 *
 *   npm run smoke:embedding-switch
 *
 * Runs at TENANCY_MODE=multi (the npm script sets it), as the billing smokes
 * do: debiting an org needs billing, which is off at `single`. The unit suite
 * mocks Prisma, so nothing there writes a vector, runs the job's SQL or
 * debits a balance. This does, with two orgs' chunks at 1536 (and documents
 * of no org):
 *
 *   [1] Start: a model with no index, an inactive model and the model in use
 *       are each refused with their own code and words; the estimate counts
 *       every chunk; a start to a 768-wide model answers the `Run` in the
 *       designed shape; a second start answers 409.
 *   [2] Re-embedding, through the job: the embed call is the smoke's own (no
 *       provider is called) and counts every text it embeds. The first run
 *       stops half way through a 150-chunk document (the call throws after
 *       its first 100) and a poisoned document throws on every call: both are
 *       recorded with their reason, and the switch is `ready` with them
 *       listed. The next run embeds only the 50 chunks left and tries the
 *       poisoned one again; the one after, with it healed, finishes it. No
 *       text is embedded twice. Every chunk of both orgs then has a side
 *       vector of the new model, with its model, provider and width.
 *   [3] Search, for each org, returns the same ids for the same query before
 *       the start, during re-embedding, at `ready` and after cancel.
 *   [4] Isolation, when the database forces the row policies (the CI
 *       `smoke-multi` shape): as org A, the side table, progress and failures
 *       hold none of B's rows; a raw count of B's rows answers 0.
 *   [5] Cost: each org's spend is on its `Run` row; the operator pays, so the
 *       cost rows carry no org, are not chargeable, and A, which holds a
 *       prepaid balance, is not debited and its month's spend is not counted.
 *       With the who-pays function swapped to answer "the org" for A, A's next
 *       re-embedding is written in A and debited from its balance.
 *   [6] Cancel removes every side vector and search answers as before; a
 *       cancel after `done` is refused.
 *
 * And the real embed path once: the switch's model through its provider row
 * (a local provider this smoke answers itself), as org A under its grant.
 *
 * It pins its own embedding model for the run and refuses to start while the
 * install has a pin of its own or a switch running, so it never changes an
 * operator's choice. Every row it makes is prefixed `smoke-es` and removed at
 * the end, and at the start of the next run should this one be killed.
 */
import '@/prisma/load-env';

import { Prisma } from '@prisma/client';

import { setAiCharging } from '@/lib/billing/ai-charging';
import { grantBalance } from '@/lib/billing/balance/staff';
import { aiCharging } from '@/lib/billing/plans';
import { prisma } from '@/lib/db/client';
import { getOrCreateDefaultKnowledgeBase } from '@/lib/orchestration/knowledge/document-manager';
import {
  embedWithSwitchModel,
  type SwitchEmbedResult,
} from '@/lib/orchestration/knowledge/embedding-switch/embed';
import { estimateEmbeddingSwitch } from '@/lib/orchestration/knowledge/embedding-switch/estimate';
import { readEmbeddingSwitchRun } from '@/lib/orchestration/knowledge/embedding-switch/read';
import { runEmbeddingSwitchJob } from '@/lib/orchestration/knowledge/embedding-switch/reembed';
import {
  cancelEmbeddingSwitch,
  startEmbeddingSwitch,
} from '@/lib/orchestration/knowledge/embedding-switch/start';
import {
  EmbeddingSwitchError,
  type EmbeddingSwitchRun,
} from '@/lib/orchestration/knowledge/embedding-switch/types';
import { forgetOrgProviderPolicy } from '@/lib/orchestration/llm/org-provider-policy';
import { forgetSpendCaps, getMonthToDateOrgSpend } from '@/lib/orchestration/llm/spend-caps';
import { searchKnowledge } from '@/lib/orchestration/knowledge/search';
import { invalidateOrchestrationSettingsCache } from '@/lib/orchestration/settings';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { isMultiTenant, runAsOrg, runAsSystem } from '@/lib/tenancy/context';
import { writeOrgProviderPolicy } from '@/lib/tenancy/org-settings';
import {
  emptyPriceBookContent,
  serializePriceBookContent,
  type PriceBookContent,
} from '@/lib/validations/price-book';

const PREFIX = 'smoke-es';
const stamp = Date.now().toString(36);
const startedAt = new Date();
const PROVIDER_SLUG = `${PREFIX}-provider`;
const BASE_URL = 'http://127.0.0.1:9';
const TOPIC = 'harbour tide tables';
const FIXTURE_NOTE = 'smoke:embedding-switch fixture';
const CREDIT = 1_000_000n;
/** Tokens the smoke's embed call reports per text: priced, so a cost shows. */
const TOKENS_PER_TEXT = 100_000;

/** The models the run makes, by key. The target is a priced id at a width it can be asked for. */
const MODELS = {
  current: { slug: `${PREFIX}-1536`, modelId: `${PREFIX}-1536`, dimensions: 1536, isActive: true },
  target: {
    slug: `${PREFIX}-te3s-768`,
    modelId: 'text-embedding-3-small',
    dimensions: 768,
    isActive: true,
  },
  w512: { slug: `${PREFIX}-512`, modelId: `${PREFIX}-512`, dimensions: 512, isActive: true },
  inactive: {
    slug: `${PREFIX}-inactive`,
    modelId: `${PREFIX}-inactive-768`,
    dimensions: 768,
    isActive: false,
  },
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

/** Answer the smoke's provider for the one real-path call. */
let providerCalls = 0;
function interceptEmbeddings(): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(BASE_URL) && url.endsWith('/embeddings')) {
      providerCalls += 1;
      const raw = typeof init?.body === 'string' ? init.body : '{}';
      const body = JSON.parse(raw) as { input: string | string[]; model: string };
      const width = body.model === MODELS.target.modelId ? 768 : 1536;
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

/** The smoke's embed call for the job: counts each text, and fails as told. */
const embedded = new Map<string, number>();
const failing = { bigAfterFirstCall: true, poison: true };
let bigCalls = 0;
function stubEmbed(texts: string[], model: { dimensions: number }): Promise<SwitchEmbedResult> {
  if (failing.poison && texts.some((t) => t.includes('POISON'))) {
    return Promise.reject(new Error('poison: the provider refused this text'));
  }
  if (texts.some((t) => t.includes(' big '))) {
    if (failing.bigAfterFirstCall && bigCalls >= 1) {
      return Promise.reject(new Error('stopped half way: the embed call threw after 100 chunks'));
    }
    bigCalls += 1;
  }
  for (const text of texts) embedded.set(text, (embedded.get(text) ?? 0) + 1);
  return Promise.resolve({
    embeddings: texts.map((t) => fakeEmbedding(t, model.dimensions)),
    inputTokens: TOKENS_PER_TEXT * texts.length,
    ownKey: false,
    isLocal: false,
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

/** Whether the row policies are enforced here (`db:tenancy:enable` ran). */
async function policiesForced(): Promise<boolean> {
  const rows = await runAsSystem(
    'smoke: rls flags',
    () =>
      prisma.$queryRaw<Array<{ forced: boolean }>>`
      SELECT relrowsecurity AND relforcerowsecurity AS forced
        FROM pg_class WHERE oid = to_regclass('ai_knowledge_chunk_switch_vector')
    `
  );
  return rows[0]?.forced === true;
}

/** Rows a run (this one, or a killed one) left, found by the prefix. */
async function sweep(): Promise<void> {
  await runAsSystem('smoke:embedding-switch sweep', async () => {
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
    for (const { id } of switches) {
      await prisma.aiCostLog.deleteMany({
        where: { metadata: { path: ['switchId'], equals: id } },
      });
    }
    await prisma.aiEmbeddingSwitch.deleteMany({ where: { id: { in: switches.map((s) => s.id) } } });
    const orgs = await prisma.org.findMany({
      where: { slug: { startsWith: `${PREFIX}-` } },
      select: { id: true },
    });
    for (const org of orgs) await prisma.org.deleteMany({ where: { id: org.id } });
    await prisma.billingLedgerEntry.deleteMany({
      where: { orgId: null, reversesEntryId: { not: null }, createdAt: { gte: startedAt } },
    });
    await prisma.billingLedgerEntry.deleteMany({
      where: { orgId: null, createdAt: { gte: startedAt } },
    });
    await prisma.billingLot.deleteMany({ where: { orgId: null, createdAt: { gte: startedAt } } });
    await prisma.aiKnowledgeDocument.deleteMany({ where: { slug: { startsWith: `${PREFIX}-` } } });
    await prisma.aiProviderModel.deleteMany({ where: { slug: { startsWith: `${PREFIX}-` } } });
    await prisma.aiProviderConfig.deleteMany({ where: { slug: PROVIDER_SLUG } });
    await prisma.user.deleteMany({ where: { email: { startsWith: `${PREFIX}-` } } });
  });
  invalidateOrchestrationSettingsCache();
}

/** The published price list this smoke prices by: found by its note, or made once. */
async function fixtureVersion(): Promise<string> {
  return runAsSystem('smoke:embedding-switch price book fixture', async () => {
    const found = await prisma.priceBookVersion.findFirst({
      where: { status: 'PUBLISHED', note: FIXTURE_NOTE },
      select: { id: true },
    });
    if (found) return found.id;
    const content: PriceBookContent = {
      ...emptyPriceBookContent(),
      microsPerUsd: { unit: 100n * CREDIT },
      tiers: [{ key: 'standard', label: 'Standard', markupBps: 3_000 }],
      defaultTier: 'standard',
    };
    const last = await prisma.priceBookVersion.aggregate({ _max: { number: true } });
    const now = new Date();
    const made = await prisma.priceBookVersion.create({
      data: {
        status: 'PUBLISHED',
        number: (last._max.number ?? 0) + 1,
        effectiveFrom: now,
        publishedAt: now,
        note: FIXTURE_NOTE,
        content: serializePriceBookContent(content),
      },
      select: { id: true },
    });
    return made.id;
  });
}

interface Fixture {
  userId: string;
  orgA: string;
  orgB: string;
  providerId: string;
  /** Every smoke chunk, by group. */
  chunks: { a: string[]; b: string[]; none: string[] };
  bigDocumentId: string;
  poisonDocumentId: string;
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
      MODELS.current.modelId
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
          description: 'smoke:embedding-switch fixture',
          capabilities: ['embedding'],
          tierRole: 'embedding',
          reasoningDepth: 'none',
          latency: 'fast',
          costEfficiency: 'very_high',
          contextLength: 'n_a',
          toolUse: 'none',
          bestRole: 'Embedding fixture for smoke:embedding-switch',
          dimensions: model.dimensions,
          isActive: model.isActive,
        },
      });
    }
    const pinned = await prisma.aiProviderModel.findUniqueOrThrow({
      where: { slug: MODELS.current.slug },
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
      data: { slug: `${PREFIX}-${label}-${stamp}`, name: `Smoke switch ${label.toUpperCase()}` },
      select: { id: true },
    });
    await writeOrgProviderPolicy(org.id, { approved: [provider.id] });
    forgetOrgProviderPolicy(org.id);
    return org.id;
  };
  const orgA = await makeOrg('a');
  const orgB = await makeOrg('b');

  let bigDocumentId = '';
  const a = await runAsOrg(orgA, async () => {
    const kb = await getOrCreateDefaultKnowledgeBase();
    bigDocumentId = await document(kb, 'a-big');
    const small = await document(kb, 'a-small');
    return [
      ...(await insertChunks(bigDocumentId, 'a-big', 150, ' big ')),
      ...(await insertChunks(small, 'a-small', 3)),
    ];
  });
  let poisonDocumentId = '';
  const b = await runAsOrg(orgB, async () => {
    const kb = await getOrCreateDefaultKnowledgeBase();
    const one = await document(kb, 'b-one');
    poisonDocumentId = await document(kb, 'b-poison');
    return [
      ...(await insertChunks(one, 'b-one', 3)),
      ...(await insertChunks(poisonDocumentId, 'b-poison', 2, 'POISON ')),
    ];
  });
  // Documents of no org: their own group. In the install org's knowledge base.
  const installKb = await runAsOrg(INSTALL_ORG_ID, () => getOrCreateDefaultKnowledgeBase());
  const none = await runAsSystem('smoke: a document of no org', async () => {
    const doc = await document(installKb, 'none', null);
    return insertChunks(doc, 'none', 2);
  });

  return {
    userId: user.id,
    orgA,
    orgB,
    providerId: provider.id,
    chunks: { a, b, none },
    bigDocumentId,
    poisonDocumentId,
  };
}

async function searchIds(orgId: string): Promise<string[]> {
  const results = await runAsOrg(orgId, () => searchKnowledge(TOPIC, undefined, 100, 2));
  return results.map((r) => r.chunk.id);
}

async function refusal(fn: () => Promise<unknown>): Promise<EmbeddingSwitchError | null> {
  try {
    await fn();
    return null;
  } catch (err) {
    return err instanceof EmbeddingSwitchError ? err : null;
  }
}

async function sideVectors(switchId: string, chunkIds: string[]) {
  return runAsSystem(
    'smoke: read side vectors',
    () =>
      prisma.$queryRaw<
        Array<{ chunkId: string; model: string; provider: string; width: number; dims: number }>
      >`
      SELECT "chunkId", "embeddingModel" AS model, "embeddingProvider" AS provider,
             "embeddingDimension" AS width, vector_dims(embedding) AS dims
        FROM ai_knowledge_chunk_switch_vector
       WHERE "switchId" = ${switchId} AND "chunkId" = ANY(${chunkIds}::text[])
    `
  );
}

/** As the routes call them: inside the install org, where the admin is. */
const asAdmin = <T>(fn: () => Promise<T>): Promise<T> => runAsOrg(INSTALL_ORG_ID, fn);

const startAsAdmin = (...args: Parameters<typeof startEmbeddingSwitch>) =>
  asAdmin(() => startEmbeddingSwitch(...args));
const cancelAsAdmin = () => asAdmin(() => cancelEmbeddingSwitch());
const estimateAsAdmin = (...args: Parameters<typeof estimateEmbeddingSwitch>) =>
  asAdmin(() => estimateEmbeddingSwitch(...args));
const readRun = (id: string) => asAdmin(() => readEmbeddingSwitchRun(id));

/** As the platform job runs it: under the system scope. */
const runJob = (options: Parameters<typeof runEmbeddingSwitchJob>[0]) =>
  runAsSystem('smoke: the embeddingSwitch job', () => runEmbeddingSwitchJob(options));

function orgOf(run: EmbeddingSwitchRun | null, orgId: string | null) {
  return run?.orgs.find((o) => o.orgId === orgId);
}

async function main(): Promise<void> {
  if (!isMultiTenant()) {
    console.error(
      '✗ smoke:embedding-switch needs TENANCY_MODE=multi (debiting an org needs billing)'
    );
    process.exit(1);
  }
  if (!(await dbReachable())) {
    console.log('– no database reachable; skipped');
    return;
  }
  await sweep();
  const pin = await runAsSystem('smoke: pin', () =>
    prisma.aiOrchestrationSettings.findUnique({
      where: { slug: 'global' },
      select: { activeEmbeddingModelId: true },
    })
  );
  if (pin?.activeEmbeddingModelId) {
    console.error('✗ the install has an embedding model of its own pinned; not changing it');
    process.exit(1);
  }
  const running = await prisma.aiEmbeddingSwitch.findFirst({
    where: { state: { in: ['embedding', 'ready', 'switching'] } },
    select: { id: true },
  });
  if (running) {
    console.error(`✗ a switch is running on this database (${running.id}); not starting another`);
    process.exit(1);
  }

  // The app's choice, made here because lib/app/billing.ts ships with none.
  aiCharging();
  setAiCharging({
    way: 'prepaid_unit',
    unit: { key: 'credits', singular: 'credit', plural: 'credits' },
    currencies: ['gbp'],
    rule: 'cost_plus_markup',
    reserveMicros: 0n,
  });

  const restoreFetch = interceptEmbeddings();
  try {
    const fx = await seed();
    const versionId = await fixtureVersion();
    await runAsOrg(fx.orgA, () =>
      prisma.orgPricingTerm.create({
        data: {
          orgId: fx.orgA,
          kind: 'VERSION_PIN',
          versionId,
          effectiveFrom: new Date(Date.now() - 24 * 60 * 60 * 1000),
          reason: 'smoke:embedding-switch',
        },
      })
    );
    await grantBalance(fx.orgA, { amountMicros: 100n * CREDIT, reason: 'smoke opening grant' });
    const balanceOf = async (orgId: string): Promise<bigint> =>
      runAsOrg(orgId, async () => {
        const account = await prisma.orgBillingAccount.findUniqueOrThrow({
          where: { orgId },
          select: { balanceMicros: true },
        });
        return account.balanceMicros;
      });
    const openingBalance = await balanceOf(fx.orgA);

    const baseline = { a: await searchIds(fx.orgA), b: await searchIds(fx.orgB) };
    check(
      baseline.a.length > 0 && baseline.b.length > 0,
      `search finds each org's chunks before the switch (A ${baseline.a.length}, B ${baseline.b.length})`
    );
    const sameSearch = async (when: string): Promise<void> => {
      const a = await searchIds(fx.orgA);
      const b = await searchIds(fx.orgB);
      check(
        JSON.stringify(a) === JSON.stringify(baseline.a),
        `A's search returns the same ids as before the start, ${when}`
      );
      check(
        JSON.stringify(b) === JSON.stringify(baseline.b),
        `B's search returns the same ids as before the start, ${when}`
      );
    };

    console.log('\nThe real embed path: the new model through its provider row, as org A');
    const target = await runAsSystem('smoke: target id', () =>
      prisma.aiProviderModel.findUniqueOrThrow({
        where: { slug: MODELS.target.slug },
        select: { id: true },
      })
    );
    const callsBefore = providerCalls;
    const real = await runAsOrg(fx.orgA, () =>
      embedWithSwitchModel(['one', 'two'], {
        modelId: MODELS.target.modelId,
        provider: PROVIDER_SLUG,
        dimensions: 768,
        providerModelId: target.id,
      })
    );
    check(
      providerCalls - callsBefore === 1 &&
        real.embeddings.length === 2 &&
        real.embeddings[0].length === 768,
      `one call to the provider, two 768-wide vectors (${providerCalls - callsBefore} call(s))`
    );
    check(real.isLocal && !real.ownKey, 'local, on no org key of its own');

    console.log('\n[1] Start');
    const request = { modelId: MODELS.target.modelId, provider: PROVIDER_SLUG };
    const noIndex = await refusal(() =>
      startAsAdmin({ modelId: MODELS.w512.modelId }, { userId: fx.userId })
    );
    const inactive = await refusal(() =>
      startAsAdmin({ modelId: MODELS.inactive.modelId }, { userId: fx.userId })
    );
    const inUse = await refusal(() =>
      startAsAdmin({ modelId: MODELS.current.modelId }, { userId: fx.userId })
    );
    check(
      noIndex?.code === 'EMBEDDING_WIDTH_NOT_INDEXED',
      `a 512-wide model is refused: ${noIndex?.message}`
    );
    check(
      inactive?.code === 'MODEL_NOT_ACTIVE',
      `an inactive model is refused: ${inactive?.message}`
    );
    check(inUse?.code === 'MODEL_IN_USE', `the model in use is refused: ${inUse?.message}`);
    check(
      new Set([noIndex?.message, inactive?.message, inUse?.message]).size === 3,
      'each with its own message'
    );

    const total = await runAsSystem('smoke: count chunks', () => prisma.aiKnowledgeChunk.count());
    const estimate = await estimateAsAdmin(request);
    check(
      estimate.chunks === total,
      `the estimate counts every chunk (${estimate.chunks} of ${total})`
    );
    check(estimate.local && estimate.estimatedCostUsd === 0, 'a local model is estimated free');

    const run = await startAsAdmin(request, { userId: fx.userId });
    check(
      JSON.stringify(Object.keys(run).sort()) ===
        JSON.stringify(
          [
            'id',
            'state',
            'fromModelId',
            'toModelId',
            'startedAt',
            'startedBy',
            'chunksDone',
            'chunksTotal',
            'costUsd',
            'failedDocuments',
            'orgs',
            'switchedAt',
            'providerUnreachableSince',
          ].sort()
        ),
      'the Run has exactly the designed keys'
    );
    check(
      run.state === 'embedding' &&
        run.fromModelId === MODELS.current.modelId &&
        run.toModelId === MODELS.target.modelId &&
        run.startedBy?.id === fx.userId &&
        run.chunksDone === 0 &&
        run.chunksTotal === total &&
        run.switchedAt === null,
      `it is embedding, from ${run.fromModelId} to ${run.toModelId}, started by the admin, 0 of ${run.chunksTotal} chunks`
    );
    const a0 = orgOf(run, fx.orgA);
    check(
      a0?.documentsTotal === 2 && a0.documentsDone === 0 && a0.name === 'Smoke switch A',
      'org A is listed by name with its 2 documents'
    );
    check(orgOf(run, null)?.name === null, 'the documents of no org are a group of their own');
    const second = await refusal(() => startAsAdmin(request, { userId: fx.userId }));
    check(second?.code === 'SWITCH_RUNNING' && second.status === 409, 'a second start answers 409');
    await sameSearch('after the start');

    console.log('\n[2] Re-embedding: stopped half way, a poisoned document, resumed');
    const run1 = await runJob({ embed: stubEmbed });
    const bigDone = fx.chunks.a.filter((id) => id.includes('a-big'));
    const after1 = await sideVectors(run.id, bigDone);
    check(
      after1.length === 100,
      `the first run stored 100 of the big document's 150 chunks before the call threw (${after1.length})`
    );
    check(run1.failed >= 2, `the big and the poisoned document failed (${run1.failed})`);
    await sameSearch('during re-embedding');
    const r1 = await readRun(run.id);
    check(
      r1?.state === 'ready',
      `with only failed documents left, the switch is ready (${r1?.state})`
    );
    const bFailed = orgOf(r1, fx.orgB)?.failed ?? [];
    check(
      bFailed.length === 1 &&
        bFailed[0].documentId === fx.poisonDocumentId &&
        bFailed[0].reason.includes('poison') &&
        bFailed[0].name === `${PREFIX} b-poison`,
      `B lists the poisoned document with its reason: ${bFailed[0]?.reason}`
    );
    check(
      (orgOf(r1, fx.orgA)?.failed ?? []).some((f) => f.reason.includes('half way')),
      'A lists the big document with the reason it stopped'
    );

    failing.bigAfterFirstCall = false;
    const embeddedBefore = [...embedded.values()].reduce((s, n) => s + n, 0);
    const run2 = await runJob({ embed: stubEmbed });
    const embeddedRun2 = [...embedded.values()].reduce((s, n) => s + n, 0) - embeddedBefore;
    check(
      embeddedRun2 === 50 && run2.embedded === 50,
      `the next run embedded only the 50 chunks left (${embeddedRun2} texts, ${run2.embedded} stored)`
    );
    const poisonTries = await runAsOrg(fx.orgB, () =>
      prisma.aiEmbeddingSwitchFailure.findFirst({
        where: { switchId: run.id, documentId: fx.poisonDocumentId },
        select: { tries: true },
      })
    );
    check(
      poisonTries?.tries === 2,
      `the poisoned document was tried again (${poisonTries?.tries} tries)`
    );

    failing.poison = false;
    await runJob({ embed: stubEmbed });
    const r3 = await readRun(run.id);
    check(
      r3?.state === 'ready' && r3.failedDocuments === 0,
      `healed, the poisoned document is embedded and no failure is left (${r3?.failedDocuments})`
    );
    const smokeTexts = [...embedded.entries()].filter(([t]) => t.startsWith(TOPIC));
    const ours = fx.chunks.a.length + fx.chunks.b.length + fx.chunks.none.length;
    check(
      smokeTexts.length === ours && smokeTexts.every(([, n]) => n === 1),
      `every one of the ${ours} smoke chunks was embedded exactly once (${smokeTexts.length} texts, max ${Math.max(...smokeTexts.map(([, n]) => n))})`
    );
    const all = [...fx.chunks.a, ...fx.chunks.b, ...fx.chunks.none];
    const vectors = await sideVectors(run.id, all);
    check(
      vectors.length === all.length &&
        vectors.every(
          (v) =>
            v.model === MODELS.target.modelId &&
            v.provider === 'openai-compatible' &&
            v.width === 768 &&
            v.dims === 768
        ),
      `every chunk of both orgs and of no org has a 768-wide side vector of ${MODELS.target.modelId} (${vectors.length} of ${all.length})`
    );
    await sameSearch('at ready');

    console.log('\n[4] Isolation');
    if (await policiesForced()) {
      const asA = await runAsOrg(fx.orgA, async () => ({
        vectors: await prisma.aiKnowledgeChunkSwitchVector.findMany({
          where: { switchId: run.id },
          select: { orgId: true },
        }),
        progress: await prisma.aiEmbeddingSwitchOrg.findMany({ select: { orgId: true } }),
        failures: await prisma.aiEmbeddingSwitchFailure.findMany({ select: { orgId: true } }),
        rawB: await prisma.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM ai_knowledge_chunk_switch_vector WHERE "orgId" = ${fx.orgB}
        `,
      }));
      const bRows = await runAsSystem('smoke: B side rows', () =>
        prisma.aiKnowledgeChunkSwitchVector.count({ where: { orgId: fx.orgB } })
      );
      check(bRows > 0, `B holds side vectors (${bRows})`);
      check(
        asA.vectors.length > 0 && asA.vectors.every((v) => v.orgId === fx.orgA),
        `as A, the side table holds A's ${asA.vectors.length} rows and none of B's`
      );
      check(
        asA.progress.every((p) => p.orgId === fx.orgA) &&
          asA.failures.every((f) => f.orgId === fx.orgA),
        'as A, progress and failures hold none of B'
      );
      check(
        asA.rawB[0]?.n === 0,
        `as A, a raw count of B's side vectors answers 0 (${asA.rawB[0]?.n})`
      );
    } else {
      console.log(
        '  – the row policies are not forced on this database; run it on one that is (CI smoke-multi) for this section'
      );
    }

    console.log('\n[5] Cost: the operator pays by default');
    forgetSpendCaps();
    const costRows = await runAsSystem('smoke: switch cost rows', () =>
      prisma.aiCostLog.findMany({
        where: { metadata: { path: ['switchId'], equals: run.id } },
        select: { id: true, orgId: true, chargeable: true, totalCostUsd: true, metadata: true },
      })
    );
    const forA = costRows.filter(
      (r) => (r.metadata as Prisma.JsonObject | null)?.forOrgId === fx.orgA
    );
    check(
      costRows.length > 0 && costRows.every((r) => r.orgId === null && r.chargeable === false),
      `every cost row (${costRows.length}) carries no org and is not chargeable`
    );
    check(forA.length > 0, `A's calls are on rows that name A in their metadata (${forA.length})`);
    const r5 = await readRun(run.id);
    const costA = orgOf(r5, fx.orgA)?.costUsd ?? 0;
    const costB = orgOf(r5, fx.orgB)?.costUsd ?? 0;
    const rowsA = forA.reduce((s, r) => s + r.totalCostUsd, 0);
    check(
      costA > 0 && costB > 0 && Math.abs(costA - rowsA) < 1e-9,
      `each org's spend is on its Run row (A $${costA.toFixed(4)} = its cost rows' $${rowsA.toFixed(4)}, B $${costB.toFixed(4)})`
    );
    check(
      (await balanceOf(fx.orgA)) === openingBalance,
      'A holds a prepaid balance and is not debited'
    );
    check(
      (await runAsOrg(fx.orgA, () => getMonthToDateOrgSpend(fx.orgA))) === 0,
      "A's month's spend does not count it"
    );

    console.log('    …and with the who-pays function swapped to the org, A pays');
    const late = await runAsOrg(fx.orgA, async () => {
      const kb = await getOrCreateDefaultKnowledgeBase();
      const doc = await document(kb, 'a-late');
      return { doc, chunks: await insertChunks(doc, 'a-late', 2) };
    });
    await runJob({
      embed: stubEmbed,
      payer: ({ orgId }) => (orgId === fx.orgA ? 'org' : 'operator'),
    });
    const paidByA = await runAsOrg(fx.orgA, () =>
      prisma.aiCostLog.findMany({
        where: { orgId: fx.orgA, metadata: { path: ['switchId'], equals: run.id } },
        select: { id: true, chargeable: true },
      })
    );
    check(
      paidByA.length === 1 && paidByA[0].chargeable === true,
      `A's late document is on one cost row written in A, chargeable (${paidByA.length})`
    );
    const usage = await runAsOrg(fx.orgA, () =>
      prisma.billingLedgerEntry.findMany({
        where: { orgId: fx.orgA, costLogId: { in: paidByA.map((r) => r.id) } },
        select: { amountMicros: true, kind: true },
      })
    );
    check(
      usage.length === 1 && usage[0].kind === 'USAGE' && usage[0].amountMicros < 0n,
      `and it is debited from A's balance (${usage[0]?.amountMicros} micros)`
    );
    forgetSpendCaps();
    check(
      (await runAsOrg(fx.orgA, () => getMonthToDateOrgSpend(fx.orgA))) > 0,
      "and counted in A's month's spend"
    );
    check(
      (await sideVectors(run.id, late.chunks)).length === 2,
      "A's late chunks have their side vectors"
    );
    // So search's answer is the baseline's again; its side vectors go with it.
    await runAsOrg(fx.orgA, () => prisma.aiKnowledgeDocument.delete({ where: { id: late.doc } }));

    console.log('\n[6] Cancel');
    const cancelled = await cancelAsAdmin();
    check(cancelled.id === run.id && cancelled.state === 'cancelled', 'the Run is cancelled');
    const left = await runAsSystem('smoke: side rows left', () =>
      prisma.aiKnowledgeChunkSwitchVector.count({ where: { switchId: run.id } })
    );
    check(left === 0, `every side vector is removed (${left} left)`);
    await sameSearch('after cancel');
    const idle = await runJob({ embed: stubEmbed });
    check(idle.skipped === 'no_switch', 'the job finds no switch to work on');

    const again = await startAsAdmin(request, { userId: fx.userId });
    // As the cut-over (t-1253) will leave it.
    await prisma.aiEmbeddingSwitch.update({
      where: { id: again.id },
      data: { state: 'done', switchedAt: new Date() },
    });
    const afterDone = await refusal(() => cancelAsAdmin());
    check(
      afterDone?.code === 'SWITCH_NOT_CANCELLABLE' && afterDone.status === 409,
      `a cancel after done is refused: ${afterDone?.message}`
    );
  } finally {
    restoreFetch();
    await sweep();
  }

  if (failures > 0) {
    console.error(`\n✗ ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\n✓ smoke:embedding-switch passed');
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    void prisma.$disconnect();
  });
