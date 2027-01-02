/**
 * The one server read of which org a request names before its session
 * (§140 t-1138).
 *
 * Every server reader of "which org is this request for" goes through
 * {@link requestOrg}: the guards, the admin pages, shared-settings access,
 * the orgs list and the maintenance bypass. A whole-tree test
 * (`tests/unit/lib/tenancy/request-org-readers.test.ts`) refuses any other
 * reader of `TENANT_HEADER_NAME`.
 *
 * **The host's org is derived here, from `Host`, never from a header.** The
 * proxy's matcher skips some paths (anything ending in an image extension), so
 * on those a client's own `x-sunrise-org`, or none at all, reaches the server
 * untouched. On an org host this module looks the host up itself, through
 * `lib/tenancy/host-routing.ts` and its cache, and ignores the header; so
 * correctness does not rest on the proxy having run. Only on any other host
 * does it read `x-sunrise-org`, which the proxy writes from the fork's
 * resolver, as before.
 *
 * Neither answer is a membership. The guard verifies the caller may enter the
 * org, exactly as it verifies a session's own choice.
 */

import { cache } from 'react';
import { headers } from 'next/headers';

import { APIError, ForbiddenError, NotFoundError } from '@/lib/api/errors';
import { logger } from '@/lib/logging';
import { HostLookupError, resolveHostOrg } from '@/lib/tenancy/host-routing';
import { HOST_RETRY_AFTER_SECONDS } from '@/lib/tenancy/host-proxy';
import { TENANT_HEADER_NAME } from '@/lib/tenancy/resolver';

/** The org an org host names, and the kind of host it is. */
export interface RequestHostOrg {
  orgId: string;
  hostKind: 'subdomain';
}

/**
 * The org this request's host names, or `null` on a host that names none (the
 * install host, and any host outside the parent). Never reads a header.
 *
 * Throws `NotFoundError` (404) for a host that names no org it could (an
 * unknown, held or released name, or a suspended org's), and
 * `HostLookupError` (503) when the lookup could not be made. Neither falls
 * back to the session's org. For public pages, which have no session.
 */
export const getRequestHostOrg = cache(async (): Promise<RequestHostOrg | null> =>
  hostOrgOf((await headers()).get('host'))
);

/**
 * {@link getRequestHostOrg} for a given `Host` value. The credential checks
 * use it with the request a route handler was handed, so they do not need a
 * Next request scope (a handler called directly, as the smoke harness does,
 * has none).
 */
async function hostOrgOf(host: string | null): Promise<RequestHostOrg | null> {
  let answer;
  try {
    answer = await resolveHostOrg(host);
  } catch (error) {
    if (error instanceof HostLookupError) {
      logger.error('Host lookup failed; refusing the request', error, {
        host: error.host,
        reason: error.reason,
      });
    }
    throw error;
  }
  if (answer.kind === 'unknown') throw new NotFoundError('Not found');
  if (answer.kind === 'org') return { orgId: answer.orgId, hostKind: answer.hostKind };
  return null;
}

/**
 * The org this request names before its session: the host's org on an org
 * host (any `x-sunrise-org` header ignored), else the fork resolver's answer
 * the proxy wrote, else `null`. Pass it where the guards' entry rule takes the
 * "header" org (`enterSessionOrg`, `sessionActingOrgId`): it wins over the
 * session's `activeOrgId`, and is verified like it.
 *
 * Throws as {@link getRequestHostOrg} does.
 */
export async function requestOrg(): Promise<string | null> {
  const host = await getRequestHostOrg();
  if (host) return host.orgId;
  return (await headers()).get(TENANT_HEADER_NAME) || null;
}

/**
 * {@link requestOrg} for headers kept from a request that may be over, where
 * `next/headers` has nothing to read: the problem log, working out whose
 * failure it was. The host's org wins here too, and the answer is verified the
 * same way. Throws as {@link getRequestHostOrg} does.
 */
export async function requestOrgOf(requestHeaders: Headers): Promise<string | null> {
  const host = await hostOrgOf(requestHeaders.get('host'));
  if (host) return host.orgId;
  return requestHeaders.get(TENANT_HEADER_NAME) || null;
}

/**
 * Whether a credential that entered `credentialOrgId` may act on this host. A
 * key is bound to the org it was minted in, so org B's key on org A's host
 * would act in B while the address says A. Always true off an org host.
 * `credentialOrgId` is `null` for an unbound platform key, which no org host
 * serves. Reads `Host` from `request`, the one the handler was handed.
 */
export async function credentialServesHost(
  request: Request,
  credentialOrgId: string | null
): Promise<boolean> {
  const host = await hostOrgOf(request.headers.get('host'));
  return !host || credentialOrgId === host.orgId;
}

/** {@link credentialServesHost}, as a 403 for the guards. */
export async function refuseCredentialOffHost(
  request: Request,
  credentialOrgId: string | null
): Promise<void> {
  if (!(await credentialServesHost(request, credentialOrgId))) {
    throw new ForbiddenError('This credential is not for this address');
  }
}

/** Why a credential is not served on this host, for a route with no guard to answer it. */
export interface CredentialHostRefusal {
  status: number;
  code: string;
  message: string;
  /** Seconds to wait before asking again, on a 503. */
  retryAfter?: number;
}

/**
 * {@link credentialServesHost} for a route that answers for itself (the
 * embed and MCP routes): `null` when the credential is served here, else the
 * refusal to send. A 403 for another org's credential; the host's own 404,
 * or a 503 with `retryAfter`, when the host names no org or could not be
 * checked, so none of them reaches the client as a bare 500.
 */
export async function credentialHostRefusal(
  request: Request,
  credentialOrgId: string | null
): Promise<CredentialHostRefusal | null> {
  try {
    if (await credentialServesHost(request, credentialOrgId)) return null;
    return { status: 403, code: 'FORBIDDEN', message: 'This credential is not for this address' };
  } catch (error) {
    if (!(error instanceof APIError)) throw error;
    return {
      status: error.status,
      code: error.code ?? 'ERROR',
      message: error.message,
      ...(error instanceof HostLookupError ? { retryAfter: HOST_RETRY_AFTER_SECONDS } : {}),
    };
  }
}
