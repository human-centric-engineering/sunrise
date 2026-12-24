/**
 * Every shared error path hands its failure to the problem log, once, with the
 * org and the person the real guards decided. The real guards, response
 * helpers, stream helper and capture; only the write is a double.
 *
 * @see lib/problem-log/capture.ts
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { env, logger, findMembership, getSession, storeProblem } = vi.hoisted(() => ({
  env: { TENANCY_MODE: 'multi', BETTER_AUTH_URL: 'https://app.example.com' },
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
  findMembership: vi.fn(),
  getSession: vi.fn(),
  storeProblem: vi.fn(),
}));
vi.mock('@/lib/env', () => ({ env }));
vi.mock('@/lib/logging', () => ({ logger }));
vi.mock('@/lib/db/client', () => ({ prisma: { orgMembership: { findUnique: findMembership } } }));
vi.mock('@/lib/auth/config', () => ({ auth: { api: { getSession } } }));
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveApiKey: vi.fn(() => Promise.resolve(null)),
}));
vi.mock('next/headers', () => ({ headers: vi.fn(() => Promise.resolve(new Headers())) }));
vi.mock('@/lib/problem-log/store', () => ({ storeProblem }));

import { POST as reportCrash } from '@/app/api/v1/client-errors/route';
import { onRequestError } from '@/instrumentation';
import { APIError } from '@/lib/api/errors';
import { errorResponse } from '@/lib/api/responses';
import { sseResponse } from '@/lib/api/sse';
import { resolveApiKey } from '@/lib/auth/api-keys';
import { withAdminAuth, withAuth } from '@/lib/auth/guards';
import { recordFailure } from '@/lib/errors/failure';
import { errorReferenceFromDigest } from '@/lib/errors/reference';
import {
  __resetProblemCaptureForTests,
  installProblemCapture,
  type PendingProblem,
} from '@/lib/problem-log/capture';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { runAsOrg, runAsSystem } from '@/lib/tenancy/context';
import { runInTargetOrg } from '@/lib/tenancy/target-org';
import { createMockAuthSession } from '@/tests/helpers/auth';

const ORG = 'cmorg000000000000000other';
const NOT_ABOUT_OWNERSHIP = {
  ownership: { decidedBy: 'nothing', because: 'Fixture: about the failure, not the rows.' },
} as const;

let userId = '';
function signIn(role: 'USER' | 'ADMIN' = 'USER', activeOrgId: string = ORG): void {
  const base = createMockAuthSession();
  userId = base.user.id;
  getSession.mockResolvedValue({
    session: { ...base.session, activeOrgId },
    user: { ...base.user, role },
  });
}

const request = () =>
  new NextRequest('http://localhost:3000/api/v1/test', { headers: { 'x-request-id': 'req-1' } });

/** The one failure captured. */
async function captured(): Promise<PendingProblem> {
  await vi.waitFor(() => expect(storeProblem).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(storeProblem).toHaveBeenCalledOnce();
  return storeProblem.mock.calls[0]?.[0] as PendingProblem;
}

async function referenceOf(res: Response): Promise<string> {
  const body = (await res.json()) as { error: { reference: string } };
  return body.error.reference;
}

beforeEach(() => {
  vi.clearAllMocks();
  storeProblem.mockResolvedValue({ id: 'p1', orgId: ORG });
  findMembership.mockResolvedValue({ role: 'OWNER', org: { status: 'ACTIVE' } });
  signIn();
  installProblemCapture();
});
afterEach(() => __resetProblemCaptureForTests());

describe('a guarded route', () => {
  it('that throws is captured once, in the org and for the person', async () => {
    const res = await withAuth(() => {
      throw new APIError('Could not export', 'EXPORT_FAILED', 502);
    }, NOT_ABOUT_OWNERSHIP)(request());
    expect(await captured()).toMatchObject({
      reference: await referenceOf(res),
      orgId: ORG,
      userId,
      requestId: 'req-1',
      errorCode: 'EXPORT_FAILED',
    });
  });

  it('that throws behind the admin guard is captured the same way', async () => {
    signIn('ADMIN', INSTALL_ORG_ID);
    await withAdminAuth(() => {
      throw new Error('boom');
    }, NOT_ABOUT_OWNERSHIP)(request());
    expect(await captured()).toMatchObject({ orgId: INSTALL_ORG_ID, userId });
  });

  it('that answers with a 5xx of its own is captured, with its code', async () => {
    const res = await withAuth(
      () => errorResponse('Could not export', { code: 'EXPORT_FAILED', status: 502 }),
      NOT_ABOUT_OWNERSHIP
    )(request());
    expect(await captured()).toMatchObject({
      reference: await referenceOf(res),
      orgId: ORG,
      userId,
      responseCode: 'EXPORT_FAILED',
    });
  });

  it('that records a failure and answers with its reference is captured once', async () => {
    const related = { kind: 'export', id: 'e1' };
    const res = await withAuth(() => {
      const reference = recordFailure('Export failed', new Error('x'), {
        problem: { code: 'EXPORT_FAILED', related },
      });
      return errorResponse('Could not export', { status: 502, reference });
    }, NOT_ABOUT_OWNERSHIP)(request());
    expect(await captured()).toMatchObject({
      reference: await referenceOf(res),
      problem: { code: 'EXPORT_FAILED', related },
    });
  });

  it('that refuses with a 4xx is not captured', async () => {
    await withAuth(
      () => errorResponse('Not found', { code: 'NOT_FOUND', status: 404 }),
      NOT_ABOUT_OWNERSHIP
    )(request());
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(storeProblem).not.toHaveBeenCalled();
  });
});

describe('work for an org on somebody’s request', () => {
  const OTHER = 'cmorg000000000000000third';
  const fail = async () => {
    recordFailure('Failed', new Error('x'));
  };
  /** Runs `work` in an admin route, for an admin acting in the install org. */
  async function inAdminRoute(work: () => Promise<unknown>): Promise<PendingProblem> {
    signIn('ADMIN', INSTALL_ORG_ID);
    await withAdminAuth(async () => {
      await work();
      return new Response();
    }, NOT_ABOUT_OWNERSHIP)(request());
    return captured();
  }

  it('names nobody in a job, whichever org it runs for', async () => {
    const job = await inAdminRoute(() => runAsOrg(OTHER, fail, { source: 'job' }));
    expect(job).toMatchObject({ orgId: OTHER, requestId: 'req-1' });
    expect(job.userId).toBeUndefined();

    storeProblem.mockClear();
    const own = await inAdminRoute(() => runAsOrg(INSTALL_ORG_ID, fail, { source: 'job' }));
    expect(own.orgId).toBe(INSTALL_ORG_ID);
    expect(own.userId).toBeUndefined();
  });

  it('names nobody in the system scope', async () => {
    expect((await inAdminRoute(() => runAsSystem('test', fail))).userId).toBeUndefined();
  });

  it('names nobody in an org they administer from outside, though the session is kept', async () => {
    const problem = await inAdminRoute(() => runInTargetOrg(OTHER, fail));
    expect(problem.orgId).toBe(OTHER);
    expect(problem.userId).toBeUndefined();
  });

  it('names nobody when an admin’s API key set it off, which enters no org', async () => {
    signIn('ADMIN', INSTALL_ORG_ID);
    vi.mocked(resolveApiKey).mockResolvedValueOnce({
      session: await getSession(),
      scopes: ['admin'],
    } as Awaited<ReturnType<typeof resolveApiKey>>);
    await withAdminAuth(async () => {
      await runAsOrg(OTHER, fail);
      return new Response();
    }, NOT_ABOUT_OWNERSHIP)(request());
    const problem = await captured();
    expect(problem.orgId).toBe(OTHER);
    expect(problem.userId).toBeUndefined();
  });
});

it('a stream that breaks after the handler returned still knows its org and person', async () => {
  const res = await withAuth(
    (req) =>
      sseResponse(
        (async function* () {
          yield { type: 'start' };
          await new Promise((resolve) => setTimeout(resolve, 5));
          throw new Error('boom');
        })(),
        { signal: req.signal }
      ),
    NOT_ABOUT_OWNERSHIP
  )(request());
  const text = await res.text();
  const problem = await captured();
  expect(problem).toMatchObject({ orgId: ORG, userId, problem: { code: 'STREAM_FAILED' } });
  expect(text).toContain(problem.reference);
});

describe('a failure with no guard', () => {
  const nextRequest = { path: '/x', method: 'GET', headers: { cookie: 'session=1' } };
  const context = {
    routerKind: 'App Router',
    routePath: '/x',
    renderSource: 'react-server-components',
    revalidateReason: undefined,
  } as const;

  it('in a page is captured with the headers to find the session by', async () => {
    const error = Object.assign(new Error('boom'), { digest: '42' });
    await onRequestError(error, nextRequest, { ...context, routeType: 'render' });
    expect(await captured()).toMatchObject({
      reference: errorReferenceFromDigest('42'),
      orgId: null,
      problem: { code: 'PAGE_FAILED' },
      sessionHeaders: { cookie: 'session=1' },
    });
  });

  it('in a route is captured as a request', async () => {
    await onRequestError(new Error('boom'), nextRequest, { ...context, routeType: 'route' });
    expect(await captured()).toMatchObject({ problem: { code: 'REQUEST_FAILED' } });
  });

  it('in the browser is captured only for someone signed in', async () => {
    const res = await reportCrash(
      new NextRequest('http://localhost:3000/api/v1/client-errors', {
        method: 'POST',
        body: JSON.stringify({ boundary: 'route', name: 'TypeError' }),
      })
    );
    const { data } = (await res.json()) as { data: { reference: string } };
    expect(await captured()).toMatchObject({
      reference: data.reference,
      problem: { code: 'BROWSER_CRASHED' },
      sessionRequired: true,
    });
  });
});
