/**
 * Failures Next catches itself, and the hook that passes them on.
 *
 * @see lib/errors/request-error.ts
 * @see instrumentation.ts
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logging', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { onRequestError } from '@/instrumentation';
import { recordFailure } from '@/lib/errors/failure';
import { errorReferenceFromDigest, isErrorReference } from '@/lib/errors/reference';
import { logger } from '@/lib/logging';

const context = {
  routerKind: 'App Router',
  routePath: '/orders/[id]',
  routeType: 'render',
  renderSource: 'react-server-components',
  revalidateReason: undefined,
} as const;

const request = {
  path: '/orders/secret-token?email=ada@example.com',
  method: 'GET',
  headers: { 'x-request-id': 'req-9' },
};

function logged(): Record<string, unknown> {
  expect(logger.error).toHaveBeenCalledOnce();
  return vi.mocked(logger.error).mock.calls[0][2] ?? {};
}

beforeEach(() => vi.clearAllMocks());

describe('onRequestError', () => {
  it('logs a failed render under the reference its error page works out', async () => {
    const error = Object.assign(new Error('boom'), { digest: '2338915123' });
    await onRequestError(error, request, context);

    expect(logged()).toMatchObject({
      reference: errorReferenceFromDigest('2338915123'),
      digest: '2338915123',
      requestId: 'req-9',
      endpoint: '/orders/[id]',
      routeType: 'render',
    });
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), error, expect.anything());
  });

  it('logs the route pattern, never the path or its query', async () => {
    await onRequestError(new Error('boom'), request, context);
    expect(JSON.stringify(logged())).not.toMatch(/secret-token|ada@/);
  });

  it('makes a reference for an error with no digest', async () => {
    await onRequestError(new Error('boom'), request, { ...context, routeType: 'route' });
    expect(isErrorReference(logged().reference)).toBe(true);
  });

  it('logs the reference the page shows, for an error the page recorded first', async () => {
    const error = Object.assign(new Error('boom'), { digest: '2338915123' });
    const headers = new Headers({ 'x-request-id': 'req-9' });
    recordFailure('caught in the page', error, { request: { headers } });
    vi.mocked(logger.error).mockClear();

    await onRequestError(error, request, context);
    expect(logged()).toMatchObject({ reference: errorReferenceFromDigest('2338915123') });
  });

  it('takes a thrown value that is not an error, and a repeated header', async () => {
    await onRequestError('text', { ...request, headers: { 'x-request-id': ['a', 'b'] } }, context);
    expect(logged()).toMatchObject({ requestId: 'a' });
  });

  it('leaves out a request id that does not look like one', async () => {
    const headers = { 'x-request-id': 'words a caller sent' };
    await onRequestError(new Error('boom'), { ...request, headers }, context);
    expect(logged()).not.toHaveProperty('requestId');
  });
});
