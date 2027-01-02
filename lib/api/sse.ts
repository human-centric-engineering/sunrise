/**
 * Server-Sent Events bridge
 *
 * Converts an `AsyncIterable<T>` into a streaming `Response` with the
 * `text/event-stream` content type. Each event becomes a single SSE
 * frame (`event:` + `data:`), and the stream emits periodic keepalive
 * comment frames so upstream proxies don't time out mid-stream.
 *
 * Design notes:
 * - Pure web-platform code (ReadableStream, Response, TextEncoder) —
 *   works in Node 18+ and the Edge runtime.
 * - Never forwards a raw error message to the client. If the source
 *   iterator throws, we emit one terminal sanitized error frame before
 *   closing. This is defense-in-depth on top of any upstream handler
 *   sanitization (e.g. `streaming-handler.ts`'s catch-all). The error is
 *   logged under a reference, and the frame carries the same reference.
 * - Honours an optional external `AbortSignal`. When aborted, the
 *   stream is closed cleanly — no further frames are emitted.
 *
 * Event shape: the input iterable yields `{ type: string, ... }`
 * objects. `type` becomes the SSE `event:` line; the entire object
 * (including `type`) is JSON-encoded as the `data:` payload.
 */

import { recordFailure, type RecordFailureOptions } from '@/lib/errors/failure';

const DEFAULT_KEEPALIVE_MS = 15_000;
const SSE_HEADERS: HeadersInit = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  // Disables response buffering in nginx and similar reverse proxies.
  'X-Accel-Buffering': 'no',
};

/** The last frame of a stream whose source threw. */
function terminalErrorFrame(reference: string): string {
  return formatFrame({
    type: 'error',
    code: 'stream_error',
    message: 'Stream terminated unexpectedly',
    reference,
  });
}

export interface SseResponseOptions {
  /** Interval for `: keepalive` comment frames in ms. Default 15_000. */
  keepaliveIntervalMs?: number;
  /** External abort signal — closes the stream when fired. */
  signal?: AbortSignal;
  /** Extra headers merged into the SSE response (e.g. CORS headers). */
  headers?: Record<string, string>;
  /**
   * The request, for the id on the log line if the stream fails. The guards put
   * the id in scope, so only a route without one needs to pass it.
   */
  request?: RecordFailureOptions['request'];
}

export function sseResponse<T extends { type: string }>(
  events: AsyncIterable<T>,
  options: SseResponseOptions = {}
): Response {
  const keepaliveIntervalMs = options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_MS;
  const externalSignal = options.signal;
  const encoder = new TextEncoder();

  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let abortListener: (() => void) | null = null;
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const close = (): void => {
        if (closed) return;
        closed = true;
        if (keepaliveTimer) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = null;
        }
        if (abortListener && externalSignal) {
          externalSignal.removeEventListener('abort', abortListener);
          abortListener = null;
        }
        try {
          controller.close();
        } catch {
          // Controller may already be closed if the consumer disconnected.
        }
      };

      // Keepalive: SSE comment frames starting with `:` are ignored by
      // EventSource clients but prevent proxies from timing out.
      keepaliveTimer = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(': keepalive\n\n'));
        } catch {
          // If enqueue fails the stream is closing — let close() handle it.
        }
      }, keepaliveIntervalMs);

      // External abort wiring
      if (externalSignal) {
        if (externalSignal.aborted) {
          close();
          return;
        }
        abortListener = () => close();
        externalSignal.addEventListener('abort', abortListener, { once: true });
      }

      try {
        for await (const event of events) {
          if (closed) break;
          controller.enqueue(encoder.encode(formatFrame(event)));
        }
      } catch (error) {
        // Source iterator threw. Emit a sanitized terminal frame — we
        // NEVER forward the raw error message to the client. An error the
        // handler already recorded keeps its reference and is not logged twice.
        if (!closed) {
          const reference = recordFailure('Stream failed', error, {
            request: options.request,
            meta: { errorType: 'stream' },
            problem: { code: 'STREAM_FAILED' },
          });
          try {
            controller.enqueue(encoder.encode(terminalErrorFrame(reference)));
          } catch {
            // controller unusable; fall through to close()
          }
        }
      } finally {
        close();
      }
    },
    cancel() {
      // Consumer disconnected — stop keepalive, detach abort listener.
      closed = true;
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      if (abortListener && externalSignal) {
        externalSignal.removeEventListener('abort', abortListener);
        abortListener = null;
      }
    },
  });

  return new Response(stream, { headers: { ...SSE_HEADERS, ...options.headers } });
}

function formatFrame<T extends { type: string }>(event: T): string {
  const safeType = /^[a-z0-9_]+$/i.test(event.type) ? event.type : 'unknown';
  const json = JSON.stringify(event);
  // SSE spec requires each line of a multi-line data field to start with "data:".
  // JSON.stringify can produce strings containing literal \n inside string values.
  const dataLines = json
    .split('\n')
    .map((line) => `data: ${line}`)
    .join('\n');
  return `event: ${safeType}\n${dataLines}\n\n`;
}
