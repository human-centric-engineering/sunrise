/**
 * Tests: one query at a time on a checked-out connection (lib/db/serial-connection.ts, #1438)
 *
 * The fake client below records how many of its queries are running at once,
 * which is exactly what `pg` warns about. Each query stays open until the test
 * resolves or rejects it, so the order and overlap are under the test's control.
 *
 * @see lib/db/serial-connection.ts
 */

import { describe, it, expect, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';

import { serializeCheckedOutQueries, serializeClientQueries } from '@/lib/db/serial-connection';

interface Pending {
  text: unknown;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

function fakeClient() {
  const started: Pending[] = [];
  let running = 0;
  let mostAtOnce = 0;
  const query = vi.fn(function (this: unknown, text: unknown, ...rest: unknown[]) {
    const callback = rest[rest.length - 1];
    if (typeof callback === 'function') return undefined;
    running++;
    mostAtOnce = Math.max(mostAtOnce, running);
    return new Promise((resolve, reject) => {
      started.push({
        text,
        resolve: (value) => {
          running--;
          resolve(value);
        },
        reject: (error: Error) => {
          running--;
          reject(error);
        },
      });
    });
  });
  const client = { query, release: vi.fn() } as unknown as PoolClient;
  return { client, query, started, mostAtOnce: () => mostAtOnce };
}

/** Let every settled promise's handlers run. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('serializeClientQueries', () => {
  it('starts the next query only after the one before it has settled', async () => {
    const fake = fakeClient();
    const client = serializeClientQueries(fake.client);

    const first = client.query('SELECT 1');
    const second = client.query('SELECT 2');
    const third = client.query('SELECT 3');
    await flush();

    // Asked for together, only the first has reached the connection.
    expect(fake.started.map((p) => p.text)).toEqual(['SELECT 1']);

    fake.started[0].resolve('one');
    await flush();
    expect(fake.started.map((p) => p.text)).toEqual(['SELECT 1', 'SELECT 2']);

    fake.started[1].resolve('two');
    await flush();
    fake.started[2].resolve('three');

    await expect(Promise.all([first, second, third])).resolves.toEqual(['one', 'two', 'three']);
    expect(fake.mostAtOnce()).toBe(1);
  });

  it('passes the arguments and the client through to pg unchanged', async () => {
    const fake = fakeClient();
    const client = serializeClientQueries(fake.client);
    const config = { text: 'SELECT $1', values: [1], rowMode: 'array' };

    const result = client.query(config);
    await flush();
    fake.started[0].resolve('rows');

    await expect(result).resolves.toBe('rows');
    expect(fake.query).toHaveBeenCalledWith(config);
    expect(fake.query.mock.contexts[0]).toBe(fake.client);
  });

  it('runs the next query after one fails, and still rejects the failed one', async () => {
    const fake = fakeClient();
    const client = serializeClientQueries(fake.client);

    const failing = client.query('SELECT broken');
    const next = client.query('SELECT 2');
    await flush();
    fake.started[0].reject(new Error('syntax error'));
    await expect(failing).rejects.toThrow('syntax error');

    await flush();
    expect(fake.started.map((p) => p.text)).toEqual(['SELECT broken', 'SELECT 2']);
    fake.started[1].resolve('two');
    await expect(next).resolves.toBe('two');
  });

  it('leaves the callback form alone', () => {
    const fake = fakeClient();
    const client = serializeClientQueries(fake.client);
    const callback = vi.fn();

    // A callback query goes straight to pg, even with a promise query open.
    void client.query('SELECT 1');
    (client.query as (...args: unknown[]) => unknown)('SELECT 2', [], callback);

    expect(fake.query).toHaveBeenLastCalledWith('SELECT 2', [], callback);
  });

  it('leaves a submittable query (a cursor or stream) alone', () => {
    const fake = fakeClient();
    const client = serializeClientQueries(fake.client);
    const cursor = { submit: vi.fn() };

    void client.query('SELECT 1');
    (client.query as (...args: unknown[]) => unknown)(cursor);

    expect(fake.query).toHaveBeenLastCalledWith(cursor);
  });

  it('wraps a client once, however often it is checked out', async () => {
    const fake = fakeClient();
    const once = serializeClientQueries(fake.client).query;
    const client = serializeClientQueries(fake.client);
    // The second wrap is refused outright: the same wrapper, not one queued behind another.
    expect(client.query).toBe(once);

    const first = client.query('SELECT 1');
    await flush();
    fake.started[0].resolve('one');
    await expect(first).resolves.toBe('one');
    // Wrapped twice, one call would reach pg twice.
    expect(fake.query).toHaveBeenCalledTimes(1);
  });
});

describe('serializeCheckedOutQueries', () => {
  function fakePool(client: PoolClient) {
    const connect = vi.fn((...args: unknown[]) => {
      const callback = args[0];
      if (typeof callback === 'function') {
        callback(undefined, client, vi.fn());
        return undefined;
      }
      return Promise.resolve(client);
    });
    return { pool: { connect } as unknown as Pool, connect };
  }

  it('hands out clients that run one query at a time from the promise form', async () => {
    const fake = fakeClient();
    const { pool } = fakePool(fake.client);

    const wrapped = serializeCheckedOutQueries(pool);
    expect(wrapped).toBe(pool);

    const client = await pool.connect();
    void client.query('SELECT 1');
    void client.query('SELECT 2');
    await flush();

    expect(fake.started.map((p) => p.text)).toEqual(['SELECT 1']);
  });

  it('leaves the callback form (the one pool.query uses) unwrapped', () => {
    const fake = fakeClient();
    const original = fake.client.query;
    const { pool, connect } = fakePool(fake.client);
    serializeCheckedOutQueries(pool);

    const callback = vi.fn();
    (pool.connect as (...args: unknown[]) => unknown)(callback);

    expect(connect).toHaveBeenCalledWith(callback);
    expect(callback).toHaveBeenCalledWith(undefined, fake.client, expect.any(Function));
    expect(fake.client.query).toBe(original);
  });
});
