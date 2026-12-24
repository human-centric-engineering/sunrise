/**
 * recordFailure: one failure, one reference, one log line.
 *
 * @see lib/errors/failure.ts
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logging', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { isServerFailure, recordFailure } from '@/lib/errors/failure';
import { isErrorReference } from '@/lib/errors/reference';
import { logger } from '@/lib/logging';
import { runInRequestScope } from '@/lib/logging/request-scope';

const requestWith = (id: string) =>
  new Request('http://x.test', { headers: { 'x-request-id': id } });

beforeEach(() => vi.clearAllMocks());

describe('recordFailure', () => {
  it('leaves out a request id that does not look like one, passed or in scope', async () => {
    const request = requestWith('words a caller sent');
    recordFailure('Export failed', new Error('boom'), { request });
    await runInRequestScope(request, async () => {
      recordFailure('Export failed', new Error('boom'));
    });

    const metas = vi.mocked(logger.error).mock.calls.map((call) => call[2]);
    expect(metas).toHaveLength(2);
    for (const meta of metas) expect(meta).not.toHaveProperty('requestId');
  });

  it('logs the failure with the reference it returns, beside the request id', () => {
    const error = new Error('boom');
    const reference = recordFailure('Export failed', error, {
      request: requestWith('req-1'),
      meta: { orderId: 'o1' },
    });

    expect(isErrorReference(reference)).toBe(true);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith('Export failed', error, {
      orderId: 'o1',
      reference,
      requestId: 'req-1',
    });
  });

  it('never uses the inbound request id as the reference, nor repeats for one', () => {
    const request = requestWith('K7QM-3XTP');
    const first = recordFailure('a', undefined, { request });
    const second = recordFailure('b', undefined, { request });
    expect(first).not.toBe('K7QM-3XTP');
    expect(second).not.toBe(first);
  });

  it('takes the request id from the scope the guards enter, across awaits', async () => {
    await runInRequestScope(requestWith('req-scope'), async () => {
      await Promise.resolve();
      recordFailure('later');
    });
    expect(logger.error).toHaveBeenCalledWith(
      'later',
      undefined,
      expect.objectContaining({ requestId: 'req-scope' })
    );
  });

  it('leaves the request id out when there is none, rather than making one up', () => {
    recordFailure('job failed');
    expect(vi.mocked(logger.error).mock.calls[0][2]).not.toHaveProperty('requestId');
  });

  it('writes to the logger it is given', () => {
    const log = { error: vi.fn() };
    recordFailure('mine', undefined, { log });
    expect(log.error).toHaveBeenCalledOnce();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('keeps one reference and one line for an error recorded and then thrown on', () => {
    const error = new Error('boom');
    const request = requestWith('req-1');
    const first = recordFailure('caught here', error, { request });
    const second = recordFailure('API Error', error, { request });
    expect(second).toBe(first);
    expect(logger.error).toHaveBeenCalledOnce();
  });

  it('treats the same error object in another request as a new failure', () => {
    const error = new Error('kept and thrown again');
    const first = recordFailure('API Error', error, { request: requestWith('req-1') });
    const second = recordFailure('API Error', error, { request: requestWith('req-2') });
    expect(second).not.toBe(first);
    expect(logger.error).toHaveBeenCalledTimes(2);
  });

  it('logs each of three throws of one cached error when no request id is known', () => {
    const cached = new Error('config never loaded');
    const references = [1, 2, 3].map(() => recordFailure('API Error', cached));

    expect(new Set(references).size).toBe(3);
    expect(vi.mocked(logger.error).mock.calls.map(([, , meta]) => meta)).toEqual(
      references.map((reference) => ({ reference }))
    );
  });

  it('logs under a reference it is given, though the error already has another', () => {
    const error = new Error('caught in a page, then thrown on');
    const request = requestWith('req-1');
    const first = recordFailure('caught here', error, { request });
    const shown = recordFailure('Request failed', error, { request, reference: 'K7QM-3XTP' });

    expect(shown).toBe('K7QM-3XTP');
    expect(first).not.toBe(shown);
    expect(logger.error).toHaveBeenLastCalledWith(
      'Request failed',
      error,
      expect.objectContaining({ reference: 'K7QM-3XTP' })
    );
    // And the browser's copy is still one line, however often Next reports it.
    recordFailure('Request failed', error, { request, reference: 'K7QM-3XTP' });
    expect(logger.error).toHaveBeenCalledTimes(2);
  });

  it('knows an error recorded by another copy of the module', async () => {
    const error = new Error('route to instrumentation');
    const request = requestWith('req-1');
    const first = recordFailure('caught in a route', error, { request });
    vi.resetModules();
    const other = await import('@/lib/errors/failure');
    expect(other.recordFailure).not.toBe(recordFailure);
    expect(other.recordFailure('Request failed', error, { request })).toBe(first);
  });

  it('records a thrown value that is not an object', () => {
    expect(isErrorReference(recordFailure('odd', 'just text'))).toBe(true);
    expect(logger.error).toHaveBeenCalledWith('odd', 'just text', expect.anything());
  });

  it('does not let meta replace the reference', () => {
    const reference = recordFailure('x', undefined, { meta: { reference: 'mine' } });
    expect(vi.mocked(logger.error).mock.calls[0][2]).toMatchObject({ reference });
  });
});

describe('isServerFailure', () => {
  it.each([500, 501, 502, 503, 504])('%i is one', (status) => {
    expect(isServerFailure(status)).toBe(true);
  });
  it.each([400, 401, 403, 404, 409, 412, 413, 422, 429])('%i is not', (status) => {
    expect(isServerFailure(status)).toBe(false);
  });
});
