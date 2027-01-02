/**
 * POST /api/v1/client-errors: public, so what it refuses matters most.
 *
 * @see app/api/v1/client-errors/route.ts
 */

import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { log, logger } = vi.hoisted(() => {
  const make = () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() });
  return { log: make(), logger: make() };
});
vi.mock('@/lib/logging', () => ({ logger }));
vi.mock('@/lib/api/context', () => ({ getRouteLogger: vi.fn(() => Promise.resolve(log)) }));

import { POST } from '@/app/api/v1/client-errors/route';
import { isErrorReference } from '@/lib/errors/reference';
import { findRateLimitRule } from '@/lib/security/rate-limit-policy';

function post(body: BodyInit, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest('http://localhost:3000/api/v1/client-errors', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-request-id': 'req-5', ...headers },
    body,
    ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
  });
}

beforeEach(() => vi.clearAllMocks());

describe('POST /api/v1/client-errors', () => {
  it('logs the crash and answers with the reference on the log line', async () => {
    const eventId = '0123456789abcdef0123456789abcdef';
    const res = await POST(post(JSON.stringify({ boundary: 'route', name: 'TypeError', eventId })));
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(isErrorReference(body.data.reference)).toBe(true);
    expect(log.error).toHaveBeenCalledExactlyOnceWith('Page crashed in the browser', undefined, {
      errorType: 'browser',
      boundary: 'route',
      name: 'TypeError',
      eventId,
      reference: body.data.reference,
      requestId: 'req-5',
    });
  });

  it.each([
    ['an extra field', { boundary: 'route', name: 'Error', message: 'FREE TEXT' }],
    ['a name off the list', { boundary: 'route', name: 'FREE TEXT' }],
    ['a boundary off the list', { boundary: 'FREE TEXT', name: 'Error' }],
    ['an event id that is not one', { boundary: 'route', name: 'Error', eventId: 'FREE TEXT' }],
    ['a reference of its own', { boundary: 'route', name: 'Error', reference: 'FREE TEXT' }],
    ['nothing', {}],
  ])('refuses %s, and logs none of it', async (_what, body) => {
    const res = await POST(post(JSON.stringify(body)));
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain('FREE TEXT');
    expect(log.error).not.toHaveBeenCalled();
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('FREE TEXT');
  });

  it('refuses a body that is not JSON', async () => {
    expect((await POST(post('nope'))).status).toBe(400);
  });

  it('stops reading a long body, whatever length it declares', async () => {
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(new Uint8Array(512).fill(32));
      },
    });
    const res = await POST(post(endless));
    expect(res.status).toBe(413);
    expect(sent).toBeLessThan(10);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('is capped per IP by the policy table', () => {
    expect(findRateLimitRule('/api/v1/client-errors')).toMatchObject({ tier: 'api', key: 'ip' });
  });
});
