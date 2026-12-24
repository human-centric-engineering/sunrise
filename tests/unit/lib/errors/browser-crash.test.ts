/**
 * Telling the server about a browser crash.
 *
 * @see lib/errors/browser-crash.ts
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { reportBrowserCrash } from '@/lib/errors/browser-crash';

const fetchMock = vi.fn();

function answer(body: unknown, status = 201): Response {
  return Response.json(body, { status });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

describe('reportBrowserCrash', () => {
  it('sends the kind of error and nothing the error says', async () => {
    fetchMock.mockResolvedValue(answer({ success: true, data: { reference: 'K7QM-3XTP' } }));
    const error = new TypeError('ada@example.com is undefined');

    await expect(reportBrowserCrash(error, 'route')).resolves.toBe('K7QM-3XTP');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/api/v1/client-errors');
    expect(JSON.parse(init.body)).toEqual({ boundary: 'route', name: 'TypeError' });
    expect(init.keepalive).toBe(true);
  });

  it('sends a Sentry id, and leaves out anything that is not one', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(answer({ success: true, data: { reference: 'K7QM-3XTP' } }))
    );
    const id = 'a'.repeat(32);
    await reportBrowserCrash(new Error('1'), 'global', id);
    await reportBrowserCrash(new Error('2'), 'global', 'logged');
    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(bodies).toEqual([
      { boundary: 'global', name: 'Error', eventId: id },
      { boundary: 'global', name: 'Error' },
    ]);
  });

  it('calls an unlisted name, or a thrown value, "other"', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(answer({}, 500)));
    await reportBrowserCrash(Object.assign(new Error('x'), { name: 'My words' }), 'route');
    await reportBrowserCrash('text', 'route');
    for (const [, init] of fetchMock.mock.calls) {
      expect(JSON.parse(init.body).name).toBe('other');
    }
  });

  it('reports one crash once', async () => {
    fetchMock.mockResolvedValue(answer({ success: true, data: { reference: 'K7QM-3XTP' } }));
    const error = new Error('x');
    const both = await Promise.all([
      reportBrowserCrash(error, 'route'),
      reportBrowserCrash(error, 'route'),
    ]);
    expect(both).toEqual(['K7QM-3XTP', 'K7QM-3XTP']);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    ['the network is down', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['the cap is reached', () => Promise.resolve(answer({ success: false, error: {} }, 429))],
    ['the answer is not ours', () => Promise.resolve(new Response('<html>', { status: 502 }))],
    ['there is no reference in it', () => Promise.resolve(answer({ success: true, data: {} }))],
  ])('answers null when %s', async (_why, respond) => {
    fetchMock.mockImplementation(respond);
    await expect(reportBrowserCrash(new Error('x'), 'route')).resolves.toBeNull();
  });
});
