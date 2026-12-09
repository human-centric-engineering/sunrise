/**
 * The price book's versions (§144 t-1215, `.context/billing/prepaid-balances.md#the-price-book`)
 *
 * GET  /api/v1/admin/billing/price-book — every version, the draft first,
 *      then newest first, without content; and whether this caller may change
 *      them. Beside each version: how many orgs a pin in force now holds on it
 *      (`pinnedOrgs`), who published it (`publishedByName`) and, on the draft,
 *      who started it (`startedByName`); and how the app charges (`charging`),
 *      so the staff page shows only the sections that apply (§144 t-1223).
 * POST /api/v1/admin/billing/price-book — start the draft, as a copy of the
 *      latest version (an empty price list when there is none). One at a
 *      time: a second is 409 `draft_exists`.
 *
 * Platform admin only. Every route here answers 409 `ai_charging_off` until
 * the app chooses a way to charge (`setAiCharging()`). A write from a
 * customer's org is refused (`mayChangeOrgCommercialSettings`), and every
 * write is in the admin audit log.
 */

import { successResponse } from '@/lib/api/responses';
import { getRouteLogger } from '@/lib/api/context';
import { withAdminAuth } from '@/lib/auth/guards';
import {
  createPriceBookDraft,
  listPriceBookVersions,
  PriceBookError,
} from '@/lib/billing/price-book';
import {
  PRICE_BOOK_PLATFORM_ONLY,
  refuseChargingWriteOutsideInstallOrg,
  requireChargingForStaff,
  staffChargingView,
  staffPriceBookVersions,
} from '@/lib/billing/price-book-routes';
import { priceBookErrorResponse } from '@/lib/billing/route-errors';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { getClientIP } from '@/lib/security/ip';
import { mayChangeOrgCommercialSettings } from '@/lib/tenancy/shared-settings';

export const GET = withAdminAuth(async (_request, session) => {
  try {
    const versions = await staffPriceBookVersions(await listPriceBookVersions());
    return successResponse({
      versions,
      mayChange: mayChangeOrgCommercialSettings(session.principal.credential),
      charging: staffChargingView(requireChargingForStaff()),
    });
  } catch (error) {
    if (error instanceof PriceBookError) return priceBookErrorResponse(error);
    throw error;
  }
}, PRICE_BOOK_PLATFORM_ONLY);

export const POST = withAdminAuth(
  async (request, session) => {
    const log = await getRouteLogger(request);
    refuseChargingWriteOutsideInstallOrg(session.principal.credential);
    try {
      const { draft, copiedFromId } = await createPriceBookDraft();
      logAdminAction({
        userId: session.user.id,
        action: 'billing.price_book.draft_create',
        entityType: 'price_book_version',
        entityId: draft.id,
        // The install's price list, not any one org's history.
        actingOrgId: null,
        metadata: { copiedFromId },
        clientIp: getClientIP(request),
      });
      log.info('Price book draft created', { versionId: draft.id, copiedFromId });
      return successResponse(draft, undefined, { status: 201 });
    } catch (error) {
      if (error instanceof PriceBookError) return priceBookErrorResponse(error);
      throw error;
    }
  },
  { ...PRICE_BOOK_PLATFORM_ONLY, writesSharedSettings: true }
);
