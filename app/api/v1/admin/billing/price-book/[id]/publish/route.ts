/**
 * Publish the price book draft (§144 t-1215, `.context/billing/prepaid-balances.md#versions`)
 *
 * POST /api/v1/admin/billing/price-book/[id]/publish — `{ effectiveFrom?, note }`:
 *      check the draft against the app's registration (400, naming each
 *      field, when it does not fit), give it the next number, date it (now
 *      when left out; never before now, and after every published version's)
 *      and publish it. From then on it never changes.
 *
 * Platform admin only; 409 `ai_charging_off` until the app chooses a way to
 * charge; refused from a customer's org; audited with the version, its
 * effective date and note.
 */

import { successResponse } from '@/lib/api/responses';
import { getRouteLogger } from '@/lib/api/context';
import { validateQueryParams, validateRequestBody } from '@/lib/api/validation';
import { withAdminAuth } from '@/lib/auth/guards';
import { PriceBookError, publishPriceBookDraft } from '@/lib/billing/price-book';
import {
  PRICE_BOOK_PLATFORM_ONLY,
  refuseChargingWriteOutsideInstallOrg,
} from '@/lib/billing/price-book-routes';
import { priceBookErrorResponse } from '@/lib/billing/route-errors';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { getClientIP } from '@/lib/security/ip';
import {
  priceBookVersionParamSchema,
  publishPriceBookDraftSchema,
} from '@/lib/validations/price-book';

export const POST = withAdminAuth<{ id: string }>(
  async (request, session, { params }) => {
    const log = await getRouteLogger(request);
    const { id } = validateQueryParams(
      new URLSearchParams(await params),
      priceBookVersionParamSchema
    );
    refuseChargingWriteOutsideInstallOrg(session.principal.credential);
    const body = await validateRequestBody(request, publishPriceBookDraftSchema);
    try {
      const version = await publishPriceBookDraft(id, body, session.user.id);
      logAdminAction({
        userId: session.user.id,
        action: 'billing.price_book.publish',
        entityType: 'price_book_version',
        entityId: id,
        entityName: `Version ${version.number ?? '?'}`,
        actingOrgId: null,
        metadata: {
          number: version.number,
          effectiveFrom: version.effectiveFrom?.toISOString() ?? null,
          note: version.note,
        },
        clientIp: getClientIP(request),
      });
      log.info('Price book version published', {
        versionId: id,
        number: version.number,
        effectiveFrom: version.effectiveFrom?.toISOString() ?? null,
      });
      return successResponse(version);
    } catch (error) {
      if (error instanceof PriceBookError) return priceBookErrorResponse(error);
      throw error;
    }
  },
  { ...PRICE_BOOK_PLATFORM_ONLY, writesSharedSettings: true }
);
