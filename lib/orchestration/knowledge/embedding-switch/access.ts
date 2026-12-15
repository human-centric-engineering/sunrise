/**
 * The install-org rule for the switch's two READS (§132 t-1252).
 *
 * `GET .../switch` names every org's progress and failed documents, and
 * `POST .../switch/estimate` counts every org's chunks. Neither writes, so
 * neither may declare `writesSharedSettings` (the guard's option is for writes,
 * and `tests/unit/scripts/ci/shared-settings-writes.test.ts` refuses it on a
 * read). They ask the same rule here instead, as the per-org usage read does
 * (`app/api/v1/admin/orchestration/costs/orgs/route.ts`): at `multi`, a
 * platform admin switched into a customer's org is refused with the same 403
 * and reason; an admin API key, which enters no org, is let through.
 */

import { APIError, ErrorCodes } from '@/lib/api/errors';
import { logger } from '@/lib/logging';
import { getTenantContext } from '@/lib/tenancy/context';
import {
  canChangeSharedSettings,
  SHARED_SETTINGS_REFUSAL_CODE,
} from '@/lib/tenancy/shared-settings';

/** The words an admin sees when refused. */
export const SWITCH_READ_REFUSAL =
  "The embedding switch covers every organisation's documents and can only be viewed from the install organisation. Switch to the install organisation to see it.";

/** Throw a 403 unless this caller reads from the install org (or is an admin API key). */
export function assertSwitchReadFromInstallOrg(principal: {
  credential?: string;
  userId?: string;
}): void {
  if (principal.credential === 'api-key' || canChangeSharedSettings()) return;
  logger.warn('tenancy: refused an embedding switch read outside the install org', {
    actorUserId: principal.userId ?? null,
    activeOrgId: getTenantContext()?.orgId ?? null,
  });
  throw new APIError(SWITCH_READ_REFUSAL, ErrorCodes.FORBIDDEN, 403, {
    reason: SHARED_SETTINGS_REFUSAL_CODE,
  });
}
