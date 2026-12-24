/**
 * Embeddable Chat Widget — Streaming (SSE)
 *
 * POST /api/v1/embed/chat/stream
 *
 * Authenticates via `X-Embed-Token` header (not session).
 * Sets CORS headers dynamically from the token's `allowedOrigins`.
 * Reuses `streamChat()` from the orchestration chat handler.
 *
 * Authentication: Embed token (no session required).
 */

import { NextRequest, NextResponse } from 'next/server';
import { errorResponse } from '@/lib/api/responses';
import { z } from 'zod';
import { sseResponse } from '@/lib/api/sse';
import { getClientIP } from '@/lib/security/ip';
import { embedChatLimiter, createRateLimitResponse, imageLimiter } from '@/lib/security/rate-limit';
import { resolveEmbedToken, isOriginAllowed, type EmbedContext } from '@/lib/embed/auth';
import { runAsOrg } from '@/lib/tenancy/context';
import { streamChat } from '@/lib/orchestration/chat';
import { logger } from '@/lib/logging';
import { getRequestContext } from '@/lib/logging/context';
import { cuidSchema } from '@/lib/validations/common';
import { chatAttachmentsArraySchema } from '@/lib/validations/orchestration';
import { validateImageMagicBytes, validatePdfMagicBytes } from '@/lib/storage/image';
import { credentialHostRefusal } from '@/lib/tenancy/request-org';

const embedChatSchema = z.object({
  // Allow empty message when attachments are present — vision turns
  // commonly send a single photo with no text body. Server-side gate
  // continues to require non-empty input when both are empty.
  message: z.string().max(10_000),
  conversationId: cuidSchema.optional(),
  attachments: chatAttachmentsArraySchema.optional(),
});

function corsHeaders(origin: string | null, allowedOrigins: string[]): Record<string, string> {
  const effectiveOrigin =
    allowedOrigins.length === 0 ? '*' : origin && allowedOrigins.includes(origin) ? origin : '';

  if (!effectiveOrigin) return {};

  return {
    'Access-Control-Allow-Origin': effectiveOrigin,
    'Access-Control-Allow-Headers': 'Content-Type, X-Embed-Token',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
  };
}

export async function OPTIONS(request: NextRequest): Promise<NextResponse> {
  const token = request.headers.get('x-embed-token');
  if (!token) {
    return new NextResponse(null, { status: 204, headers: corsHeaders(null, []) });
  }

  const clientIp = getClientIP(request);
  const ctx = await resolveEmbedToken(token, clientIp);
  const origin = request.headers.get('origin');
  const headers = corsHeaders(origin, ctx?.allowedOrigins ?? []);

  return new NextResponse(null, { status: 204, headers });
}

export async function POST(request: NextRequest): Promise<Response> {
  const origin = request.headers.get('origin');
  const token = request.headers.get('x-embed-token');

  if (!token) {
    return NextResponse.json(
      {
        success: false,
        error: { code: 'MISSING_TOKEN', message: 'X-Embed-Token header required' },
      },
      { status: 401 }
    );
  }

  const clientIp = getClientIP(request);

  // Request-scoped logger so every embed log line — including the
  // mid-stream errors inside `streamChat` — shares a correlation key
  // plus the user-agent that characterises the anonymous caller.
  // The embed path has no session, so we use `getRequestContext` (which
  // reads request/header metadata only) rather than `getRouteLogger`,
  // which would do a wasted auth-session lookup.
  const requestContext = await getRequestContext(request);
  const log = logger.withContext(requestContext);

  const ctx = await resolveEmbedToken(token, clientIp);
  if (!ctx) {
    return NextResponse.json(
      {
        success: false,
        error: { code: 'INVALID_TOKEN', message: 'Invalid or inactive embed token' },
      },
      { status: 401 }
    );
  }

  // An org host serves only its own org's tokens (§140 t-1138).
  const hostRefusal = await credentialHostRefusal(request, ctx.orgId);
  if (hostRefusal) {
    return errorResponse(hostRefusal.message, {
      code: hostRefusal.code,
      status: hostRefusal.status,
      headers: hostRefusal.retryAfter ? { 'Retry-After': String(hostRefusal.retryAfter) } : {},
      request,
    });
  }

  // Rate limit per verified token + IP. `ctx.userId` is derived from the
  // token's row id and the IP, so a caller cannot open a fresh bucket by
  // varying the header (#701); unknown tokens were refused above and are
  // capped by the section tier in the proxy.
  const rateLimit = embedChatLimiter.check(ctx.userId);
  if (!rateLimit.success) return createRateLimitResponse(rateLimit);

  // CORS origin check
  if (!isOriginAllowed(origin, ctx.allowedOrigins)) {
    return NextResponse.json(
      { success: false, error: { code: 'ORIGIN_DENIED', message: 'Origin not allowed' } },
      { status: 403 }
    );
  }

  // Everything from here runs inside the token's org (§106): the stream, its
  // conversation writes, its cost rows. No guard wraps this route, so it
  // enters the org itself — the webhook trigger's shape.
  return runAsOrg(
    ctx.orgId,
    () => streamForToken(request, { ctx, origin, token, clientIp, log, requestContext }),
    { source: 'embed-token' }
  );
}

/** What the resolved request carries into the org scope. */
interface EmbedStreamRequest {
  ctx: EmbedContext;
  origin: string | null;
  token: string;
  clientIp: string;
  log: ReturnType<typeof logger.withContext>;
  requestContext: Awaited<ReturnType<typeof getRequestContext>>;
}

/** The stream itself, run inside the token's org scope. */
async function streamForToken(
  request: NextRequest,
  { ctx, origin, token, clientIp, log, requestContext }: EmbedStreamRequest
): Promise<Response> {
  const { requestId } = requestContext;

  // Parse body
  let body: z.infer<typeof embedChatSchema>;
  try {
    const raw: unknown = await request.json();
    body = embedChatSchema.parse(raw);
  } catch {
    return NextResponse.json(
      { success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid request body' } },
      { status: 400 }
    );
  }

  // Require either text or at least one attachment — a turn with
  // neither is an empty submit and gets rejected at the boundary.
  if (!body.message.trim() && (!body.attachments || body.attachments.length === 0)) {
    return NextResponse.json(
      {
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Message or attachment required' },
      },
      { status: 400 }
    );
  }

  // Attachment-bearing turns get the same rate-limit bucket + magic-
  // byte validation as the admin / consumer routes. Per-agent / global
  // / capability gates run inside `streamChat`.
  const corsResponseHeaders = corsHeaders(origin, ctx.allowedOrigins);
  if (body.attachments && body.attachments.length > 0) {
    const attachmentLimit = imageLimiter.check(`image:embed:${token}:${clientIp}`);
    if (!attachmentLimit.success) return createRateLimitResponse(attachmentLimit);

    for (const attachment of body.attachments) {
      if (attachment.mediaType.startsWith('image/')) {
        const buffer = Buffer.from(attachment.data, 'base64');
        const validation = validateImageMagicBytes(buffer);
        if (!validation.valid || validation.detectedType !== attachment.mediaType) {
          log.warn('Embed image attachment magic-byte validation failed', {
            agentSlug: ctx.agentSlug,
            userId: ctx.userId,
            declaredMediaType: attachment.mediaType,
            detectedMediaType: validation.detectedType,
            error: validation.error,
          });
          return NextResponse.json(
            {
              success: false,
              error: {
                code: 'IMAGE_INVALID_TYPE',
                message:
                  'Attachment is not a valid image file. Magic bytes do not match the declared MIME type.',
              },
            },
            { status: 415, headers: corsResponseHeaders }
          );
        }
      } else if (attachment.mediaType === 'application/pdf') {
        const buffer = Buffer.from(attachment.data, 'base64');
        if (!validatePdfMagicBytes(buffer)) {
          log.warn('Embed PDF attachment magic-byte validation failed', {
            agentSlug: ctx.agentSlug,
            userId: ctx.userId,
          });
          return NextResponse.json(
            {
              success: false,
              error: {
                code: 'IMAGE_INVALID_TYPE',
                message: 'Attachment is not a valid PDF file. The %PDF- header is missing.',
              },
            },
            { status: 415, headers: corsResponseHeaders }
          );
        }
      }
    }
  }

  log.info('Embed chat stream started', {
    agentSlug: ctx.agentSlug,
    userId: ctx.userId,
    conversationId: body.conversationId,
    attachmentCount: body.attachments?.length ?? 0,
  });

  const events = streamChat({
    message: body.message,
    agentSlug: ctx.agentSlug,
    userId: ctx.userId,
    conversationId: body.conversationId,
    attachments: body.attachments,
    requestId,
    // Reliable only for same-origin embeds, where the first-party
    // SameSite=Lax `sunrise_vid` cookie accompanies the request. On a
    // cross-site embed the cookie isn't sent, so this is either empty or a
    // fresh per-request id that does not correlate across requests — the
    // durable cross-request key there is the `embed_<hash>` userId above.
    visitorId: requestContext.visitorId,
    signal: request.signal,
  });

  return sseResponse(events, {
    signal: request.signal,
    headers: corsResponseHeaders,
    request,
  });
}
