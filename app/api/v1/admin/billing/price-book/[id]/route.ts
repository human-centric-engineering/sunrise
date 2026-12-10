/**
 * One price book version (§144 t-1215, `.context/billing/prepaid-balances.md#the-price-book`)
 *
 * GET    /api/v1/admin/billing/price-book/[id] — the version, with its content
 *        as stored: every amount a decimal string. On the draft also
 *        `publishProblems` (what publishing would refuse today, each naming
 *        its field) and `modelsWithoutRate` (the models in use it has no
 *        token rate for, or null unless the app prices by token rates); both
 *        null on a published version (§144 t-1223).
 * PATCH  /api/v1/admin/billing/price-book/[id] — `{ content?, note? }`:
 *        replace the draft's content (checked for shape only; it is checked
 *        against the app as it is published), its note, or both.
 * DELETE /api/v1/admin/billing/price-book/[id] — delete the draft.
 *
 * A published version cannot be changed or deleted: 409 `not_a_draft` here,
 * and the database refuses it whoever asks. Platform admin only; 409
 * `ai_charging_off` until the app chooses a way to charge; writes are
 * refused from a customer's org and audited.
 */

import { successResponse } from '@/lib/api/responses';
import { getRouteLogger } from '@/lib/api/context';
import { validateQueryParams, validateRequestBody } from '@/lib/api/validation';
import { withAdminAuth } from '@/lib/auth/guards';
import {
  deletePriceBookDraft,
  getPriceBookVersion,
  PriceBookError,
  updatePriceBookDraft,
} from '@/lib/billing/price-book';
import {
  draftPublishProblems,
  modelsWithoutRateIn,
  PRICE_BOOK_PLATFORM_ONLY,
  refuseChargingWriteOutsideInstallOrg,
  requireChargingForStaff,
} from '@/lib/billing/price-book-routes';
import { priceBookErrorResponse } from '@/lib/billing/route-errors';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { getClientIP } from '@/lib/security/ip';
import {
  priceBookVersionParamSchema,
  updatePriceBookDraftSchema,
} from '@/lib/validations/price-book';

export const GET = withAdminAuth<{ id: string }>(async (_request, _session, { params }) => {
  const { id } = validateQueryParams(
    new URLSearchParams(await params),
    priceBookVersionParamSchema
  );
  try {
    const version = await getPriceBookVersion(id);
    if (version.status !== 'DRAFT') {
      return successResponse({ ...version, publishProblems: null, modelsWithoutRate: null });
    }
    const charging = requireChargingForStaff();
    const [publishProblems, modelsWithoutRate] = await Promise.all([
      draftPublishProblems(version.id, version.content, charging),
      modelsWithoutRateIn(version.content, charging),
    ]);
    return successResponse({ ...version, publishProblems, modelsWithoutRate });
  } catch (error) {
    if (error instanceof PriceBookError) return priceBookErrorResponse(error);
    throw error;
  }
}, PRICE_BOOK_PLATFORM_ONLY);

export const PATCH = withAdminAuth<{ id: string }>(
  async (request, session, { params }) => {
    const log = await getRouteLogger(request);
    const { id } = validateQueryParams(
      new URLSearchParams(await params),
      priceBookVersionParamSchema
    );
    refuseChargingWriteOutsideInstallOrg(session.principal.credential);
    const body = await validateRequestBody(request, updatePriceBookDraftSchema);
    try {
      const result = await updatePriceBookDraft(id, body);
      if (result.changedFields.length > 0 || result.noteChanged) {
        logAdminAction({
          userId: session.user.id,
          action: 'billing.price_book.draft_update',
          entityType: 'price_book_version',
          entityId: id,
          actingOrgId: null,
          // Which fields moved, not the prices: the published content is the record.
          metadata: { changedFields: result.changedFields, noteChanged: result.noteChanged },
          clientIp: getClientIP(request),
        });
        log.info('Price book draft updated', { versionId: id, fields: result.changedFields });
      }
      return successResponse(result.draft);
    } catch (error) {
      if (error instanceof PriceBookError) return priceBookErrorResponse(error);
      throw error;
    }
  },
  { ...PRICE_BOOK_PLATFORM_ONLY, writesSharedSettings: true }
);

export const DELETE = withAdminAuth<{ id: string }>(
  async (request, session, { params }) => {
    const log = await getRouteLogger(request);
    const { id } = validateQueryParams(
      new URLSearchParams(await params),
      priceBookVersionParamSchema
    );
    refuseChargingWriteOutsideInstallOrg(session.principal.credential);
    try {
      await deletePriceBookDraft(id);
      logAdminAction({
        userId: session.user.id,
        action: 'billing.price_book.draft_delete',
        entityType: 'price_book_version',
        entityId: id,
        actingOrgId: null,
        clientIp: getClientIP(request),
      });
      log.info('Price book draft deleted', { versionId: id });
      return successResponse({ id, deleted: true });
    } catch (error) {
      if (error instanceof PriceBookError) return priceBookErrorResponse(error);
      throw error;
    }
  },
  { ...PRICE_BOOK_PLATFORM_ONLY, writesSharedSettings: true }
);
