/**
 * The database guard `tests/setup.ts` installs in place of `@/lib/db/client`
 * (#924).
 *
 * The suite has no database (#630). Without this, a test that forgot its
 * per-file `vi.mock('@/lib/db/client')` imported the real client — a pg Pool
 * pointed at the setup's `DATABASE_URL` — and any server helper that caught the
 * connection error let the test pass on the fallback it rendered.
 *
 * The guard client imports cleanly, because many modules import the client
 * transitively and never call it. It throws on use — a model delegate
 * (`prisma.user`) or a client method (`prisma.$transaction`) — and records each
 * use, so the setup's `afterEach` fails the test even when a helper swallowed
 * the throw.
 *
 * A test that needs data mocks the client in its own file, which replaces this
 * one: `vi.mock('@/lib/db/client', () => ({ prisma: { … } }))`. A test of the
 * client module itself reads past it with `vi.importActual` or
 * `vi.doUnmock('@/lib/db/client')`.
 */

/**
 * Kept on `globalThis` so a test that calls `vi.resetModules()` — which
 * re-evaluates this module — still reports into the list the setup's
 * `afterEach` reads.
 */
const USES_KEY = Symbol.for('sunrise.tests.unmockedDbUses');

function usesList(): string[] {
  const holder = globalThis as unknown as Record<symbol, string[] | undefined>;
  return (holder[USES_KEY] ??= []);
}

/** Return the uses recorded since the last call, and clear them. */
export function takeUnmockedDbUses(): string[] {
  const uses = usesList();
  return uses.splice(0, uses.length);
}

/**
 * What the setup's hooks throw when a test reached the guard.
 *
 * @param where - who made the use: `'This test'` (the default) from
 *   `afterEach`, the file's `afterAll` for a use after its last test, or
 *   `'Code'` for the throw at the moment of use, which may be outside a test.
 */
export function unmockedDbUseMessage(uses: readonly string[], where = 'This test'): string {
  return (
    `${where} reached the database client (${[...new Set(uses)].join(', ')}), ` +
    `and the suite has no database. (A use in a beforeAll, at module load, or in an ` +
    `earlier test's unawaited work is reported by the next test to finish.) Mock '@/lib/db/client' in this file, or ` +
    `the helper that reads it. A helper that catches the error does not make this ` +
    `pass: the use is recorded either way. See tests/helpers/db-guard.ts (#924).`
  );
}

/** Throw when any use was recorded since the last check; clears the record. */
export function failOnUnmockedDbUses(where?: string): void {
  const uses = takeUnmockedDbUses();
  if (uses.length > 0) throw new Error(unmockedDbUseMessage(uses, where));
}

/**
 * A use is a model delegate or a client method (`$transaction`, `$queryRaw`,
 * …). Anything else — `then` when the client is awaited or returned from an
 * async function, symbols a matcher or `util.inspect` probes — is not, and
 * reads as it would on a plain object.
 */
function isUse(key: string | symbol, delegates: ReadonlySet<string>): key is string {
  if (typeof key !== 'string') return false;
  return delegates.has(key) || /^\$[a-zA-Z]/.test(key);
}

/**
 * @param modelNames - `Prisma.ModelName`'s values. The setup passes them in from
 *   `vi.importActual('@prisma/client')`, so a test that `vi.doMock`s
 *   `@prisma/client` cannot take them away from the guard.
 */
export function createDbGuardClient(modelNames: readonly string[]): object {
  const delegates = new Set(modelNames.map((name) => name.charAt(0).toLowerCase() + name.slice(1)));
  return new Proxy(
    {},
    {
      get(target, key, receiver) {
        if (isUse(key, delegates)) {
          const use = `prisma.${key}`;
          usesList().push(use);
          throw new Error(unmockedDbUseMessage([use], 'Code'));
        }
        return Reflect.get(target, key, receiver);
      },
    }
  );
}
