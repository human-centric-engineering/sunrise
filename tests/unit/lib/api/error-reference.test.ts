/**
 * The reference on the shared error paths: `errorResponse`, `handleAPIError`,
 * `sseResponse`, both auth guards, and the client that reads it back.
 *
 * Each test ties the reference shown to the one on the log line. A reference
 * that is in no log is worse than none.
 */

import { Prisma } from '@prisma/client';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

vi.mock('@/lib/logging', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/lib/env', () => ({ env: { NODE_ENV: 'production' } }));
vi.mock('next/headers', () => ({ headers: vi.fn(() => Promise.resolve(new Headers())) }));
vi.mock('@/lib/auth/api-keys', () => ({ resolveApiKey: vi.fn(() => Promise.resolve(null)) }));
vi.mock('@/lib/auth/config', () => ({
  auth: { api: { getSession: vi.fn(() => Promise.reject(new Error('session store down'))) } },
}));

import { APIClientError, apiErrorFromResponse } from '@/lib/api/client';
import { APIError, handleAPIError, NotFoundError, ValidationError } from '@/lib/api/errors';
import { errorResponse } from '@/lib/api/responses';
import { sseResponse } from '@/lib/api/sse';
import { withAdminAuth, withAuth } from '@/lib/auth/guards';
import { recordFailure } from '@/lib/errors/failure';
import { isErrorReference } from '@/lib/errors/reference';
import { logger } from '@/lib/logging';
import { runInRequestScope } from '@/lib/logging/request-scope';

const request = new NextRequest('http://localhost:3000/api/v1/x', {
  headers: { 'x-request-id': 'req-77' },
});

/** The one failure logged. */
function loggedMeta(): Record<string, unknown> {
  expect(logger.error).toHaveBeenCalledOnce();
  return vi.mocked(logger.error).mock.calls[0][2] ?? {};
}

beforeEach(() => vi.clearAllMocks());

describe('errorResponse', () => {
  it.each([500, 501, 502, 503])('gives a %i a reference and logs it', async (status) => {
    const { error } = await errorResponse('Broken', { code: 'X', status, request }).json();
    expect(isErrorReference(error.reference)).toBe(true);
    expect(loggedMeta()).toMatchObject({
      reference: error.reference,
      requestId: 'req-77',
      code: 'X',
      status,
    });
  });

  it('shows the reference it is given and does not log again', async () => {
    const reference = recordFailure('Failed', new Error('x'), { request });
    const { error } = await errorResponse('Broken', { status: 502, reference }).json();
    expect(error).toEqual({ message: 'Broken', reference });
    expect(logger.error).toHaveBeenCalledOnce();
  });

  it.each([400, 401, 403, 404, 409, 429])('gives a %i none, and logs nothing', async (status) => {
    const { error } = await errorResponse('No', { status, reference: 'K7QM-3XTP' }).json();
    expect(error).toEqual({ message: 'No' });
    expect(logger.error).not.toHaveBeenCalled();
  });
});

describe('handleAPIError', () => {
  it.each([
    ['an unexpected error', new Error('SECRET at host db-1')],
    ['a thrown value', 'SECRET'],
    ['a 5xx APIError', new APIError('Down', 'DOWN', 503)],
    [
      'an unknown database error',
      new Prisma.PrismaClientKnownRequestError('SECRET', { code: 'P1001', clientVersion: '7' }),
    ],
  ])('gives %s a reference that is on its log line', async (_what, thrown) => {
    const response = handleAPIError(thrown, { request });
    const { error } = await response.json();
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(isErrorReference(error.reference)).toBe(true);
    expect(loggedMeta()).toMatchObject({ reference: error.reference, requestId: 'req-77' });
  });

  it.each([
    ['validation', new ValidationError('Bad')],
    ['a Zod error', z.string().safeParse(1).error],
    ['not found', new NotFoundError()],
  ])('gives none for %s', async (_what, thrown) => {
    const { error } = await handleAPIError(thrown, { request }).json();
    expect(error).not.toHaveProperty('reference');
  });

  it('puts the request id on the line of an error the person can fix', () => {
    handleAPIError(new NotFoundError(), { request });
    expect(loggedMeta()).toMatchObject({ requestId: 'req-77' });
    expect(loggedMeta()).not.toHaveProperty('reference');
  });

  it.each([
    ['a failure', new Error('x'), true],
    ['an error the person can fix', new NotFoundError(), false],
  ])('writes one line for %s, with the route’s own logger and message', (_what, thrown, failed) => {
    const log = { error: vi.fn() };
    handleAPIError(thrown, { request, log, logMessage: 'Failed to decline' });
    expect(logger.error).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledExactlyOnceWith(
      'Failed to decline',
      thrown,
      expect.anything()
    );
    expect('reference' in log.error.mock.calls[0][2]).toBe(failed);
  });

  it('says nothing of the error itself in production', async () => {
    const thrown = new Error('SECRET at host db-1');
    const text = await handleAPIError(thrown, { request }).text();
    expect(text).not.toMatch(/SECRET|stack|\.ts/);
    expect(Object.keys(JSON.parse(text).error).sort()).toEqual(['code', 'message', 'reference']);
  });
});

describe('sseResponse', () => {
  it('puts the reference on the last frame of a stream that failed', async () => {
    const thrown = new Error('SECRET');
    async function* events(): AsyncIterable<{ type: string }> {
      yield { type: 'start' };
      throw thrown;
    }
    const text = await sseResponse(events(), { request }).text();
    const last = JSON.parse(text.trim().split('data: ').at(-1) ?? '');

    expect(last).toMatchObject({ type: 'error', code: 'stream_error' });
    expect(isErrorReference(last.reference)).toBe(true);
    expect(loggedMeta()).toMatchObject({ reference: last.reference, requestId: 'req-77' });
    expect(vi.mocked(logger.error).mock.calls[0][1]).toBe(thrown);
    expect(text).not.toContain('SECRET');
  });
});

describe('the auth guards', () => {
  const fixture = {
    ownership: { decidedBy: 'nothing', because: 'Fixture: the session lookup throws first.' },
  } as const;

  it.each([
    ['withAuth', withAuth(() => new Response(), fixture)],
    ['withAdminAuth', withAdminAuth(() => new Response())],
  ])('%s logs the request id with no request passed on', async (_name, route) => {
    const response = await route(request);
    const { error } = await response.json();
    expect(response.status).toBe(500);
    expect(loggedMeta()).toMatchObject({ reference: error.reference, requestId: 'req-77' });
  });

  it('keep the request id in scope for a stream that fails after the route returned', async () => {
    async function* events(): AsyncIterable<{ type: string }> {
      yield { type: 'start' };
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw new Error('late');
    }
    const response = await runInRequestScope(request, () => Promise.resolve(sseResponse(events())));
    await response.text();
    expect(loggedMeta()).toMatchObject({ requestId: 'req-77' });
  });
});

describe('reading it back', () => {
  it('is on the APIClientError', async () => {
    const error = await apiErrorFromResponse(errorResponse('Broken', { code: 'X', status: 500 }));
    expect(error).toBeInstanceOf(APIClientError);
    expect(error.reference).toBe(loggedMeta().reference);
  });

  it('is absent for a failure the person can fix', async () => {
    const error = await apiErrorFromResponse(errorResponse('No', { code: 'X', status: 400 }));
    expect(error.reference).toBeUndefined();
  });
});
