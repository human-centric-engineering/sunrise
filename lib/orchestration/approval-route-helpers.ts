/**
 * Shared route helpers for the public approval endpoints.
 *
 * The existing `/approvals/:id/{approve,reject}` routes serve external
 * channels (email, Slack) with no CORS. Two new sibling sub-routes per
 * action — `/approve/chat`, `/approve/embed`, `/reject/chat`,
 * `/reject/embed` — provide channel-specific entry points so the
 * server can pin the actor label and the CORS posture on the route
 * itself, rather than trusting a body field. The five route files
 * differ only in (a) which `actorLabel` they pass and (b) whether/how
 * they respond to OPTIONS preflight; everything else is centralised
 * here.
 *
 * Why not just let any caller hit `/approve` with a `?source=chat`
 * query: the actor label is server-set so a leaked HMAC token can't
 * be replayed under a misleading channel name in audit logs, and CORS
 * scoping differs per channel — admin chat is same-origin, the embed
 * widget is allowlist, and the legacy email/Slack route has no CORS.
 *
 * **The org (§107 t-708).** The token names an execution, not a
 * principal, so no guard has entered an org when these run. After the
 * token verifies, {@link runAsExecutionOrg} reads the execution's `orgId`
 * under the credential-lookup scope — that one read — and runs the action
 * inside `runAsOrg(orgId, …, { source: 'approval-token' })`, so the
 * execution read, the state change and the resumed engine all run inside
 * the org that owns the run. The status route enters the same way.
 */

import { NextRequest } from 'next/server';
import { z } from 'zod';
import { successResponse, errorResponse } from '@/lib/api/responses';
import { apiLimiter, createRateLimitResponse } from '@/lib/security/rate-limit';
import { getClientIP } from '@/lib/security/ip';
import { verifyApprovalToken } from '@/lib/orchestration/approval-tokens';
import { executeApproval, executeRejection } from '@/lib/orchestration/approval-actions';
import { resumeApprovedExecution } from '@/lib/orchestration/scheduling';
import { keepRunningAfterResponse } from '@/lib/api/after-response';
import { recordFailure } from '@/lib/errors/failure';
import { cuidSchema } from '@/lib/validations/common';
import { logger } from '@/lib/logging';
import { prisma } from '@/lib/db/client';
import { runAsCredentialLookup, runAsOrg } from '@/lib/tenancy/context';
import { isOrgRefusal, resolveCredentialOrg } from '@/lib/tenancy/entry';

const approveBodySchema = z.object({
  notes: z.string().max(5000).optional(),
});

const rejectBodySchema = z.object({
  reason: z.string().min(1).max(5000),
});

export type ApprovalActorLabel = 'token:external' | 'token:chat' | 'token:embed';

export interface ApprovalRouteOptions {
  actorLabel: ApprovalActorLabel;
  /** Optional CORS headers to apply to every response (success + error). */
  corsHeaders?: Record<string, string>;
  /**
   * When true, kick off the engine in the background to resume the run
   * after `executeApproval` succeeds, kept alive past the response. Channel routes where the user
   * is actively waiting (chat, embed) set this — without it, the
   * workflow stays in `pending` until the maintenance tick picks it
   * up (~2 minute stale threshold + ~60s tick interval). The default
   * is false to preserve the existing behaviour for the email/Slack
   * channel where the recipient typically isn't watching.
   */
  triggerResume?: boolean;
}

function applyCors(response: Response, headers: Record<string, string> | undefined): Response {
  if (!headers) return response;
  for (const [k, v] of Object.entries(headers)) response.headers.set(k, v);
  return response;
}

/**
 * Process an approve request end-to-end. Used by the shared helper
 * routes; channel-specific routes call this with their fixed
 * `actorLabel` and any CORS headers already resolved at the route
 * boundary.
 */
export async function handleApproveRequest(
  request: NextRequest,
  params: Promise<{ id: string }>,
  opts: ApprovalRouteOptions
): Promise<Response> {
  const cors = opts.corsHeaders;
  const wrap = (r: Response): Response => applyCors(r, cors);

  const clientIP = getClientIP(request);
  const rateLimit = apiLimiter.check(clientIP);
  if (!rateLimit.success) return wrap(createRateLimitResponse(rateLimit));

  const { id: rawId } = await params;
  const idParse = cuidSchema.safeParse(rawId);
  if (!idParse.success) {
    return wrap(errorResponse('Invalid execution id', { code: 'VALIDATION_ERROR', status: 400 }));
  }
  const id = idParse.data;

  const token = request.nextUrl.searchParams.get('token');
  if (!token) {
    return wrap(errorResponse('Missing approval token', { code: 'UNAUTHORIZED', status: 401 }));
  }

  try {
    const payload = verifyApprovalToken(token);
    if (payload.action !== 'approve') {
      return wrap(
        errorResponse('Token action mismatch: expected approve', {
          code: 'VALIDATION_ERROR',
          status: 400,
        })
      );
    }
    if (payload.executionId !== id) {
      return wrap(
        errorResponse('Token execution id mismatch', { code: 'VALIDATION_ERROR', status: 400 })
      );
    }
  } catch {
    return wrap(
      errorResponse('Invalid or expired approval token', { code: 'UNAUTHORIZED', status: 401 })
    );
  }

  let notes: string | undefined;
  try {
    const rawBody = await request.text();
    if (rawBody.trim()) {
      const bodyParse = approveBodySchema.safeParse(JSON.parse(rawBody));
      if (bodyParse.success) {
        notes = bodyParse.data.notes;
      }
    }
  } catch {
    // Body parsing failure is non-fatal — `notes` is optional on approve.
  }

  try {
    const result = await runAsExecutionOrg(id, async () => {
      const outcome = await executeApproval(id, { notes, actorLabel: opts.actorLabel });
      if (opts.triggerResume) {
        // In the background — the engine drives the resumed run independently;
        // any error logs through the engine's own paths. We do NOT await,
        // because the response should land before the workflow restarts, but
        // the run is kept alive past it (t-846). Started inside the org scope,
        // so the resumed run keeps it.
        keepRunningAfterResponse(resumeApprovedExecution(id), 'resumeApprovedExecution', {
          executionId: id,
        });
      }
      return outcome;
    });
    return wrap(successResponse(result));
  } catch (err) {
    return wrap(mapActionError(err, 'approve', request));
  }
}

/**
 * Process a reject request end-to-end. `reason` is required; bad
 * bodies surface as 400 rather than the silent fallback approve uses.
 */
export async function handleRejectRequest(
  request: NextRequest,
  params: Promise<{ id: string }>,
  opts: ApprovalRouteOptions
): Promise<Response> {
  const cors = opts.corsHeaders;
  const wrap = (r: Response): Response => applyCors(r, cors);

  const clientIP = getClientIP(request);
  const rateLimit = apiLimiter.check(clientIP);
  if (!rateLimit.success) return wrap(createRateLimitResponse(rateLimit));

  const { id: rawId } = await params;
  const idParse = cuidSchema.safeParse(rawId);
  if (!idParse.success) {
    return wrap(errorResponse('Invalid execution id', { code: 'VALIDATION_ERROR', status: 400 }));
  }
  const id = idParse.data;

  const token = request.nextUrl.searchParams.get('token');
  if (!token) {
    return wrap(errorResponse('Missing approval token', { code: 'UNAUTHORIZED', status: 401 }));
  }

  try {
    const payload = verifyApprovalToken(token);
    if (payload.action !== 'reject') {
      return wrap(
        errorResponse('Token action mismatch: expected reject', {
          code: 'VALIDATION_ERROR',
          status: 400,
        })
      );
    }
    if (payload.executionId !== id) {
      return wrap(
        errorResponse('Token execution id mismatch', { code: 'VALIDATION_ERROR', status: 400 })
      );
    }
  } catch {
    return wrap(
      errorResponse('Invalid or expired approval token', { code: 'UNAUTHORIZED', status: 401 })
    );
  }

  let body: z.infer<typeof rejectBodySchema>;
  try {
    const rawBody: unknown = await request.json();
    const bodyParse = rejectBodySchema.safeParse(rawBody);
    if (!bodyParse.success) {
      return wrap(
        errorResponse('Reason is required (1–5000 characters)', {
          code: 'VALIDATION_ERROR',
          status: 400,
        })
      );
    }
    body = bodyParse.data;
  } catch {
    return wrap(
      errorResponse('Invalid request body: reason is required', {
        code: 'VALIDATION_ERROR',
        status: 400,
      })
    );
  }

  try {
    const result = await runAsExecutionOrg(id, () =>
      executeRejection(id, {
        reason: body.reason,
        actorLabel: opts.actorLabel,
      })
    );
    return wrap(successResponse(result));
  } catch (err) {
    return wrap(mapActionError(err, 'reject', request));
  }
}

/**
 * Run `fn` inside the org that owns execution `executionId`, for a caller
 * holding a verified approval token and nothing else.
 *
 * The execution's `orgId` is read under `runAsCredentialLookup` — the one
 * read this route makes before it has an org — and passed through the credential
 * read rule. An execution that does not exist, whose org is suspended, or
 * that carries no org at `multi`, is the action's own `NOT_FOUND`: the
 * routes already answer that with a 404 that names nothing.
 */
export async function runAsExecutionOrg<T>(executionId: string, fn: () => Promise<T>): Promise<T> {
  const execution = await runAsCredentialLookup('approval-token', () =>
    prisma.aiWorkflowExecution.findUnique({
      where: { id: executionId },
      select: { orgId: true, org: { select: { status: true } } },
    })
  );
  const entry = execution
    ? resolveCredentialOrg(
        { orgId: execution.orgId, orgStatus: execution.org?.status ?? null },
        'approval-token'
      )
    : null;
  if (!entry || isOrgRefusal(entry)) {
    if (entry) {
      logger.warn('approval token: execution cannot enter its org', {
        executionId,
        refused: entry.refused,
      });
    }
    throw Object.assign(new Error(`Execution ${executionId} not found`), { code: 'NOT_FOUND' });
  }
  return runAsOrg(entry.orgId, fn, { source: entry.source });
}

function mapActionError(err: unknown, kind: 'approve' | 'reject', request: Request): Response {
  const error = err as Error & { code?: string };
  switch (error.code) {
    case 'NOT_FOUND':
      return errorResponse(error.message, { code: 'NOT_FOUND', status: 404 });
    case 'INVALID_STATUS':
      return errorResponse('Execution is not awaiting approval', {
        code: 'VALIDATION_ERROR',
        status: 400,
      });
    case 'TRACE_CORRUPTED':
      return errorResponse('Execution trace is corrupted', {
        code: 'VALIDATION_ERROR',
        status: 400,
      });
    case 'CONCURRENT':
      return errorResponse('Execution was already processed', { code: 'CONFLICT', status: 409 });
    // The run was held past the wait (an erasure, a busy pool): nothing was
    // written, and trying again is the answer (t-901, `withRunRowLocked`).
    case 'CONFLICT':
      return errorResponse(error.message, { code: 'CONFLICT', status: 409 });
    default:
      return errorResponse('Unexpected error', {
        code: 'INTERNAL_ERROR',
        status: 500,
        reference: recordFailure(`token ${kind} failed`, err, { request }),
      });
  }
}

/** Build CORS headers for a single allowed origin, rejecting `null`. */
export function singleOriginCorsHeaders(
  requestOrigin: string | null,
  allowedOrigin: string,
  methods: string
): Record<string, string> | undefined {
  if (!requestOrigin || requestOrigin === 'null' || requestOrigin !== allowedOrigin) {
    return undefined;
  }
  return {
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Methods': `${methods}, OPTIONS`,
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

/**
 * Build CORS headers for an exact-match allowlist.
 *
 * Returns headers only when `requestOrigin` is a non-null exact match of an
 * allowlisted origin; rejects `null` (sandboxed iframes, file://) and any
 * non-listed origin. Wildcard `'*'` is intentionally NOT supported — the
 * write-side Zod schema in `lib/validations/orchestration.ts` and the
 * read-side `parseEmbedAllowedOrigins` in `lib/orchestration/settings.ts`
 * both reject any entry that fails `new URL().origin` normalisation, so
 * `'*'` cannot reach this helper from real config. Adding wildcard support
 * here without aligning the parser pipeline produces dead code; downstream
 * forks that need wildcard CORS for these endpoints must change all three
 * sites together.
 */
export function allowlistCorsHeaders(
  requestOrigin: string | null,
  allowedOrigins: string[],
  methods: string
): Record<string, string> | undefined {
  if (!requestOrigin || requestOrigin === 'null' || !allowedOrigins.includes(requestOrigin)) {
    return undefined;
  }
  return {
    'Access-Control-Allow-Origin': requestOrigin,
    'Access-Control-Allow-Methods': `${methods}, OPTIONS`,
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}
