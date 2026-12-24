/**
 * Request scope: the request id the current call stack is serving.
 *
 * `errorResponse()`, `handleAPIError()` and `sseResponse()` have no request to
 * read and cannot await one, yet the failure they log must carry the request
 * id. The guards (`withAuth` / `withAdminAuth`) enter this scope, so anything
 * a guarded handler calls can log the id, a stream's later events included.
 *
 * Server only (`node:async_hooks`). `lib/errors/failure.ts` reaches the client
 * bundle, so it reads the store through `globalThis` and never imports this.
 * On `globalThis` for the reason `lib/tenancy/context.ts` gives, too: Next
 * evaluates a module once per module graph.
 *
 * Tenancy posture: async-local — holds a request id, no tenant data
 * (lib/tenancy/process-state.ts).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestScope {
  /** The request's `x-request-id`, as the proxy forwarded it. */
  requestId?: string;
}

const globalForRequestScope = globalThis as unknown as {
  sunriseRequestScope?: AsyncLocalStorage<RequestScope>;
};
const requestScope = (globalForRequestScope.sunriseRequestScope ??=
  new AsyncLocalStorage<RequestScope>());

/**
 * Run `fn` with the request's id in scope. A route with no guard can wrap its
 * body in this, or pass `{ request }` where it reports the failure.
 */
export function runInRequestScope<T>(
  request: { headers: Pick<Headers, 'get'> },
  fn: () => Promise<T>
): Promise<T> {
  // Read loosely: tests call a guarded route with a stand-in request that has
  // no headers, and a missing id is no reason to refuse a request.
  const requestId = request?.headers?.get('x-request-id') ?? undefined;
  return requestScope.run({ requestId }, fn);
}
