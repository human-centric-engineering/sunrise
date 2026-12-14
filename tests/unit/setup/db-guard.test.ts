/**
 * The database guard in `tests/setup.ts` (#924).
 *
 * The suite has no database (#630), yet `tests/setup.ts` sets a real-looking
 * `DATABASE_URL`, and `lib/db/client.ts` builds a real pg Pool and
 * PrismaClient. A test that forgot its per-file `vi.mock('@/lib/db/client')`
 * reached that client through any server helper. Worse than a hang: a helper
 * whose `catch` swallows the connection error let the test pass on whatever the
 * page made of the failure.
 *
 * So the setup replaces the client with one that:
 * - imports cleanly (many modules import it transitively and never call it);
 * - throws on use — a model delegate or a `$` method;
 * - records every use, and the setup's `afterEach` fails the test that made
 *   one, so a helper that swallows the throw cannot turn it into a pass.
 *
 * This file deliberately has no `vi.mock('@/lib/db/client')`: it sees the
 * same client every unmocked test sees.
 */

import { describe, it, expect } from 'vitest';
import { prisma } from '@/lib/db/client';
import { failOnUnmockedDbUses, takeUnmockedDbUses } from '@/tests/helpers/db-guard';

describe('database guard', () => {
  it('imports the client without touching the database', () => {
    expect(prisma).toBeDefined();
    expect(takeUnmockedDbUses()).toEqual([]);
  });

  it('throws on a model delegate, naming how to fix it', () => {
    expect(() => prisma.user).toThrow(
      /^Code reached the database client \(prisma\.user\).*Mock '@\/lib\/db\/client' in this file/s
    );
    expect(takeUnmockedDbUses()).toEqual(['prisma.user']);
  });

  it('throws on a client method', () => {
    expect(() => prisma.$transaction).toThrow(/prisma\.\$transaction/);
    expect(takeUnmockedDbUses()).toEqual(['prisma.$transaction']);
  });

  it('records a use a helper swallowed, which is what fails the test', async () => {
    // The shape of the defect: a server helper that catches the failure and
    // returns a fallback the page renders happily.
    const countUsers = async (): Promise<number> => {
      try {
        return await prisma.user.count();
      } catch {
        return 0;
      }
    };

    expect(await countUsers()).toBe(0);
    // The setup's afterEach throws on exactly this list. Taking it here keeps
    // this test green while proving the swallowed use was seen.
    expect(takeUnmockedDbUses()).toEqual(['prisma.user']);
  });

  it('is not tripped by awaiting or inspecting the client', async () => {
    // A module that returns the client from an async function, or a matcher
    // that prints it, probes `then` and symbols — neither is a use.
    expect(await Promise.resolve(prisma)).toBe(prisma);
    expect(String(Object.prototype.toString.call(prisma))).toBe('[object Object]');
    expect(takeUnmockedDbUses()).toEqual([]);
  });

  it('fails on a recorded use and clears it, naming who made it', () => {
    // The check both setup hooks run: `afterEach` for a test, `afterAll` for a
    // use after the file's last test, which no `afterEach` would see.
    expect(() => prisma.session).toThrow();
    expect(() => failOnUnmockedDbUses("This file's afterAll")).toThrow(
      /^This file's afterAll reached the database client \(prisma\.session\)/
    );
    expect(() => failOnUnmockedDbUses()).not.toThrow();
  });
});
