/**
 * What the price book and pricing terms routes share (§144 t-1215): their
 * guard options and the refusal for a write from outside the install org.
 */

import { APIError, ErrorCodes } from '@/lib/api/errors';
import type { AuthorizationPrincipal } from '@/lib/auth/authorization';
import {
  mayChangeOrgCommercialSettings,
  SHARED_SETTINGS_REFUSAL_CODE,
} from '@/lib/tenancy/shared-settings';

/** The guard options every one of these routes takes: platform admin only. */
export const PRICE_BOOK_PLATFORM_ONLY = {
  // Ownership: no ownership decision — a vendor surface, platform admin only. See RouteOwnership in lib/auth/guards.ts.
  ownership: {
    decidedBy: 'nothing',
    because:
      'The vendor’s own price list and what one org is charged by it: neither is any user’s, and the guard already limits this to platform admins.',
  },
} as const;

/**
 * Refuse a write unless it comes from the install org (or an unbound admin
 * API key), as assigning a plan is refused: a platform admin switched into a
 * customer's org must not change what that org, or every org, is charged.
 * Asked before the body is read, so the caller is told where to go rather
 * than how to fix a request it cannot make.
 */
export function refuseChargingWriteOutsideInstallOrg(
  credential: AuthorizationPrincipal['credential']
): void {
  if (mayChangeOrgCommercialSettings(credential)) return;
  throw new APIError(
    'Prices and pricing terms can only be changed from the install organisation. Switch to the install organisation to make this change.',
    ErrorCodes.FORBIDDEN,
    403,
    { reason: SHARED_SETTINGS_REFUSAL_CODE }
  );
}
