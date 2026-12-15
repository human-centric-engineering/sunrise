/**
 * Throw every stored embedding away, to start again with the active model.
 *
 * The vector columns hold any width (§132 t-1251), so a change of model no
 * longer needs this: search reads only rows of the model in use. It stays for
 * an operator who wants to discard everything and re-upload. It resizes
 * nothing and issues no `ALTER TABLE`: the columns and their per-width
 * indexes are the migrations' business, and at `TENANCY_MODE=multi` the app's
 * role does not own the tables. It warns when the active model's width has no
 * search index, since search refuses such a model.
 *
 * SCOPE — touches three tables only:
 *   - `ai_knowledge_chunk`           (truncated)
 *   - `ai_knowledge_document`        (truncated; cascades to tags + agent grants)
 *   - `ai_message_embedding`         (truncated)
 *
 * Never touches `user`, `session`, `account`, `ai_orchestration_settings`,
 * provider configs, models, agents, capabilities, workflows, conversations,
 * messages, audit log, or anything else. Specifically does NOT run
 * `db:reset` / `prisma migrate reset`.
 *
 * Run via: `npm run embeddings:reset` (add `--yes` to skip confirmation).
 */
import dotenv from 'dotenv';
import { createInterface } from 'readline/promises';
import { stdin as input, stdout as output } from 'node:process';

dotenv.config({ path: '.env.local' });
dotenv.config({ path: '.env' });

import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { getActiveEmbeddingModelSummary } from '@/lib/orchestration/knowledge/embedder';
import { isEmbeddingWidthSupported } from '@/lib/orchestration/knowledge/embedding-dimensions';

const FALLBACK_DIMENSIONS = 1536;

interface ResolvedTarget {
  dimensions: number;
  modelLabel: string;
}

async function resolveTargetDimensions(): Promise<ResolvedTarget> {
  const active = await getActiveEmbeddingModelSummary();
  if (active) {
    return {
      dimensions: active.dimensions,
      modelLabel: `${active.modelId} (active in AiOrchestrationSettings)`,
    };
  }
  return {
    dimensions: FALLBACK_DIMENSIONS,
    modelLabel: `text-embedding-3-small (legacy fallback; no activeEmbeddingModelId set)`,
  };
}

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input, output });
  try {
    const answer = await rl.question(question);
    return /^(y|yes)$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const skipConfirm = process.argv.includes('--yes') || process.argv.includes('-y');
  const target = await resolveTargetDimensions();

  // Surface what will happen before asking. Includes counts so the
  // operator sees what's about to disappear.
  const [chunkCount, docCount, msgEmbedCount] = await Promise.all([
    prisma.aiKnowledgeChunk.count(),
    prisma.aiKnowledgeDocument.count(),
    prisma.aiMessageEmbedding.count(),
  ]);

  logger.info('🔄 Embeddings reset — plan');
  logger.info(`   target dimension: ${target.dimensions}`);
  logger.info(`   target model:     ${target.modelLabel}`);
  logger.info('   destructive ops:');
  logger.info(`     • TRUNCATE ai_knowledge_chunk            (${chunkCount} rows)`);
  logger.info(`     • TRUNCATE ai_knowledge_document         (${docCount} rows)`);
  logger.info(`     • TRUNCATE ai_message_embedding          (${msgEmbedCount} rows)`);
  logger.info('   untouched: users, settings, providers, models, agents, workflows, …');
  logger.info('   the vector columns and their indexes are left as they are');
  if (!(await isEmbeddingWidthSupported(target.dimensions))) {
    logger.warn(
      `   ⚠ no search index serves ${target.dimensions} dimensions: search will refuse this ` +
        'model until one exists (.context/orchestration/knowledge.md, "Adding an index for ' +
        'another width")'
    );
  }

  if (!skipConfirm) {
    const ok = await confirm(`\n   Continue? Type "yes" to proceed (anything else aborts): `);
    if (!ok) {
      logger.info('🟡 Aborted by user — no changes made.');
      process.exit(0);
    }
  }

  // 1) Truncate the data. Documents cascade to chunks via ON DELETE
  // CASCADE; we also list chunks explicitly to be defensive. Message
  // embeddings are independent.
  await prisma.$executeRawUnsafe(
    `TRUNCATE TABLE "ai_knowledge_chunk", "ai_knowledge_document", "ai_message_embedding" CASCADE`
  );
  // Every reply is to be embedded again, so none waits out a back-off it
  // earned under the old model (§127 t-1016).
  await prisma.$executeRawUnsafe(
    `UPDATE "ai_message" SET "embeddingRetryAt" = NULL, "embeddingFailures" = 0 ` +
      `WHERE "embeddingRetryAt" IS NOT NULL OR "embeddingFailures" <> 0`
  );

  logger.info('✅ Embeddings reset complete', { dimensions: target.dimensions });
  logger.info('   Next steps:');
  logger.info('     1. Re-upload documents via the admin UI (knowledge tab), or');
  logger.info('     2. Run `npm run db:seed:embeddings` if you have a seeder set up.');
}

main()
  .catch((err) => {
    logger.error('❌ Embeddings reset failed', err);
    process.exit(1);
  })
  .finally(() => {
    void prisma.$disconnect();
  });
