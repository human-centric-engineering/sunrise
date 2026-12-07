/**
 * Smoke: the price book's database guarantees, against a real database
 * (§144 t-1215).
 *
 *   npm run smoke:price-book
 *
 * What the unit tests cannot show, because they mock Prisma:
 *
 *   • **A published version cannot be changed or deleted**, whoever asks. The
 *     trigger `price_book_version_immutable` refuses an update and a delete
 *     through Prisma, and the same through raw SQL, and an update that moves
 *     a row out of PUBLISHED.
 *   • **The one change it lets through** is `publishedById` set to null and
 *     nothing else, which the foreign key does when the person who published
 *     it is erased: deleting that user leaves the version, with no publisher.
 *     Setting it to null together with any other column is still refused.
 *   • **One draft at a time**: a second draft is refused by the partial
 *     unique index, while a draft stays freely editable and deletable.
 *
 * Everything runs inside one transaction that is rolled back at the end, so
 * a published version, which nothing can delete, is never left behind. Each
 * statement that is meant to fail runs inside a savepoint. Skips clean when
 * no database is reachable.
 */
import '@/prisma/load-env';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { runAsSystem } from '@/lib/tenancy/context';

const stamp = Date.now().toString(36);

let failures = 0;
function check(cond: boolean, msg: string): void {
  if (cond) {
    console.log(`  ✓ ${msg}`);
    return;
  }
  failures += 1;
  console.log(`  ✗ ${msg}`);
}

/** Thrown at the end so the transaction rolls back. */
class RollBack extends Error {}

async function dbReachable(): Promise<boolean> {
  try {
    await runAsSystem('smoke: reachability', () => prisma.$queryRaw`SELECT 1`);
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  if (!(await dbReachable())) {
    console.log('– no database reachable; skipped');
    return;
  }

  const existingDraft = await runAsSystem('smoke: price book draft check', () =>
    prisma.priceBookVersion.count({ where: { status: 'DRAFT' } })
  );
  if (existingDraft > 0) {
    // The one-draft index would refuse the smoke's own drafts; this
    // database's draft is staff's work, not the smoke's to delete.
    console.log(
      '– a price book draft already exists in this database; delete it, or run on another; skipped'
    );
    return;
  }

  await runAsSystem('smoke: price book', async () => {
    try {
      await prisma.$transaction(
        async (tx) => {
          /** Run `fn` in a savepoint; answer the error it threw, or null. */
          async function refused(
            label: string,
            fn: () => Promise<unknown>
          ): Promise<string | null> {
            const name = `sp_${label}`;
            await tx.$executeRawUnsafe(`SAVEPOINT ${name}`);
            try {
              await fn();
              await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`);
              return null;
            } catch (error) {
              await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
              return error instanceof Error ? error.message : String(error);
            }
          }
          const byTrigger = (message: string | null) =>
            message !== null && message.includes('is published and cannot be changed');

          console.log('price book: a published version');
          const publisher = await tx.user.create({
            data: {
              name: 'Smoke publisher',
              email: `smoke-price-book-${stamp}@example.test`,
              emailVerified: true,
            },
            select: { id: true },
          });
          const content = { tiers: [], defaultTier: null } satisfies Prisma.InputJsonValue;
          const version = await tx.priceBookVersion.create({
            data: { content, note: 'smoke' },
            select: { id: true },
          });
          await tx.priceBookVersion.update({
            where: { id: version.id },
            data: { note: 'drafts are editable' },
          });
          await tx.priceBookVersion.update({
            where: { id: version.id },
            data: {
              status: 'PUBLISHED',
              number: 900_000 + Math.floor(Math.random() * 99_999),
              effectiveFrom: new Date(),
              publishedAt: new Date(),
              publishedById: publisher.id,
            },
          });
          check(true, 'a draft is edited, then published');

          check(
            byTrigger(
              await refused('prisma_update', () =>
                tx.priceBookVersion.update({ where: { id: version.id }, data: { note: 'changed' } })
              )
            ),
            'an update through Prisma is refused by the trigger'
          );
          check(
            byTrigger(
              await refused('prisma_delete', () =>
                tx.priceBookVersion.delete({ where: { id: version.id } })
              )
            ),
            'a delete through Prisma is refused by the trigger'
          );
          check(
            byTrigger(
              await refused(
                'raw_update',
                () =>
                  tx.$executeRaw`UPDATE price_book_version SET content = '{}'::jsonb WHERE id = ${version.id}`
              )
            ),
            'an update through raw SQL is refused by the trigger'
          );
          check(
            byTrigger(
              await refused(
                'raw_unpublish',
                () =>
                  tx.$executeRaw`UPDATE price_book_version SET status = 'DRAFT' WHERE id = ${version.id}`
              )
            ),
            'moving it out of PUBLISHED through raw SQL is refused by the trigger'
          );
          check(
            byTrigger(
              await refused(
                'raw_delete',
                () => tx.$executeRaw`DELETE FROM price_book_version WHERE id = ${version.id}`
              )
            ),
            'a delete through raw SQL is refused by the trigger'
          );
          check(
            byTrigger(
              await refused(
                'raw_null_and_more',
                () =>
                  tx.$executeRaw`UPDATE price_book_version SET "publishedById" = NULL, note = 'sneaked' WHERE id = ${version.id}`
              )
            ),
            'setting publishedById to null together with another column is refused'
          );

          const still = await tx.priceBookVersion.findUnique({
            where: { id: version.id },
            select: { note: true, status: true, publishedById: true },
          });
          check(
            still?.note === 'drafts are editable' &&
              still.status === 'PUBLISHED' &&
              still.publishedById === publisher.id,
            'after every refusal the version is exactly as published'
          );

          console.log('price book: the publisher is erased');
          await tx.user.delete({ where: { id: publisher.id } });
          const orphan = await tx.priceBookVersion.findUnique({
            where: { id: version.id },
            select: { note: true, status: true, publishedById: true },
          });
          check(
            orphan !== null &&
              orphan.publishedById === null &&
              orphan.status === 'PUBLISHED' &&
              orphan.note === 'drafts are editable',
            'deleting the publisher keeps the version and only clears publishedById'
          );

          console.log('price book: one draft at a time');
          const draft = await tx.priceBookVersion.create({
            data: { content },
            select: { id: true },
          });
          const second = await refused('second_draft', () =>
            tx.priceBookVersion.create({ data: { content } })
          );
          check(
            second !== null && /unique|price_book_version_one_draft/i.test(second),
            'a second draft is refused by the partial unique index'
          );
          await tx.priceBookVersion.delete({ where: { id: draft.id } });
          check(
            (await tx.priceBookVersion.count({ where: { id: draft.id } })) === 0,
            'a draft is deleted'
          );

          throw new RollBack('done');
        },
        { timeout: 30_000 }
      );
    } catch (error) {
      if (!(error instanceof RollBack)) throw error;
    }
  });

  const left = await runAsSystem('smoke: price book cleanup check', () =>
    prisma.priceBookVersion.count({ where: { note: { in: ['smoke', 'drafts are editable'] } } })
  );
  check(left === 0, 'the transaction rolled back: nothing is left behind');
}

main()
  .then(async () => {
    await prisma.$disconnect();
    if (failures > 0) {
      console.error(`\n✗ ${failures} check(s) failed`);
      process.exit(1);
    }
    console.log('\n✓ smoke:price-book passed');
  })
  .catch(async (error: unknown) => {
    console.error('✗ smoke:price-book crashed:', error);
    await prisma.$disconnect();
    process.exit(1);
  });
