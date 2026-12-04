import type { Pool, PoolClient } from 'pg';

/**
 * One query at a time on a checked-out connection (#1438).
 *
 * `@prisma/adapter-pg` runs a transaction on one connection it checks out
 * with `pool.connect()`, and Prisma 7's query interpreter sends the queries
 * for sibling relation includes at the same time. At `TENANCY_MODE=multi`
 * every operation is such a transaction (`lib/db/tenancy-extension.ts`), so
 * those queries reach one `pg` client together. `pg@8` queues them and
 * warns ("Calling client.query() when the client is already executing a
 * query is deprecated"); `pg@9` will throw instead. A `Promise.all` inside an
 * interactive `$transaction` does the same at either mode.
 *
 * This makes a checked-out client start each query only after the one before
 * it has settled, in the order they were asked for. That is the order `pg`
 * already sends them in on the wire, so nothing the database sees changes;
 * only the moment `client.query()` is called does.
 *
 * Only the promise form of `pool.connect()` is wrapped: it is the one the
 * adapter's `startTransaction` uses. `pool.query()` checks out with a
 * callback and runs one query per checkout, so it never overlaps. A callback
 * or submittable query (a cursor, a stream) passes through untouched.
 */

const serialized = new WeakSet<PoolClient>();

function isSubmittable(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { submit?: unknown }).submit === 'function'
  );
}

/** Make `client` run one query at a time. Wrapping a client twice is a no-op. */
export function serializeClientQueries(client: PoolClient): PoolClient {
  if (serialized.has(client)) return client;
  serialized.add(client);

  const query = client.query.bind(client);
  let tail: Promise<unknown> = Promise.resolve();
  const settle = () => undefined;

  function serialQuery(...args: unknown[]): unknown {
    if (typeof args[args.length - 1] === 'function' || isSubmittable(args[0])) {
      return Reflect.apply(query, undefined, args);
    }
    const run = tail.then(() => Reflect.apply(query, undefined, args) as Promise<unknown>);
    tail = run.then(settle, settle);
    return run;
  }

  // pg's `query` is a set of overloads; this keeps every one of them.
  client.query = serialQuery as PoolClient['query'];
  return client;
}

/** Wrap every client `pool.connect()` hands out as a promise. Returns `pool`. */
export function serializeCheckedOutQueries(pool: Pool): Pool {
  const connect = pool.connect.bind(pool);

  function serialConnect(...args: unknown[]): unknown {
    if (args.length > 0) return Reflect.apply(connect, undefined, args);
    return (Reflect.apply(connect, undefined, []) as Promise<PoolClient>).then(
      serializeClientQueries
    );
  }

  pool.connect = serialConnect as Pool['connect'];
  return pool;
}
