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
 * It also carries who is signed in, for the problem log: the guards set it once
 * they know, and it is read only to say whose failure it was.
 *
 * Tenancy posture: async-local — holds a request id and a user id, and decides nothing
 * (lib/tenancy/process-state.ts).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestScope {
  /** The request's `x-request-id`, as the proxy forwarded it. */
  requestId?: string;
  /** Who the guard admitted: the session's user, or an API key's owner. */
  userId?: string;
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

/** Say who the current request is for. Does nothing outside {@link runInRequestScope}. */
export function setRequestUser(userId: string): void {
  const scope = requestScope.getStore();
  if (scope) scope.userId = userId;
}
