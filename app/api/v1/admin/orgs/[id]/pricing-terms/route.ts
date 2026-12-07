/**
 * One org's pricing terms (§144 t-1215, `.context/billing/prepaid-balances.md#an-orgs-terms`)
 *
 * GET  /api/v1/admin/orgs/[id]/pricing-terms — every term the org has had,
 *      newest first, and what they resolve to now: its version (pinned or
 *      current), tier, markup and own-key fee rate (`current`, null when no
 *      version is published); and whether this caller may add one.
 * POST /api/v1/admin/orgs/[id]/pricing-terms — add one term:
 *      `{ kind: 'version_pin', versionId | null }`, `{ kind: 'tier', tierKey | null }`,
 *      `{ kind: 'markup_override' | 'own_key_fee', bps | null }`, each with a
 *      `reason` and an optional `effectiveFrom` (now when left out; never
 *      before). Terms are never edited: a change is a new row.
 *
 * Platform admin only; 409 `ai_charging_off` until the app chooses a way to
 * charge. Adding a term is refused from a customer's org
 * (`mayChangeOrgCommercialSettings`), as assigning a plan is, and audited
 * (`org.pricing_term.add`).
 */

import { successResponse } from '@/lib/api/responses';
import { getRouteLogger } from '@/lib/api/context';
import { validateQueryParams, validateRequestBody } from '@/lib/api/validation';
import { withAdminAuth } from '@/lib/auth/guards';
import {
  addOrgPricingTerm,
  listOrgPricingTerms,
  PriceBookError,
  resolveOrgPricing,
} from '@/lib/billing/price-book';
import {
  PRICE_BOOK_PLATFORM_ONLY,
  refuseChargingWriteOutsideInstallOrg,
} from '@/lib/billing/price-book-routes';
import { priceBookErrorResponse } from '@/lib/billing/route-errors';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { getClientIP } from '@/lib/security/ip';
import { mayChangeOrgCommercialSettings } from '@/lib/tenancy/shared-settings';
import { addOrgPricingTermSchema } from '@/lib/validations/price-book';
import { orgIdParamSchema } from '@/lib/validations/tenancy';

/** What the org's terms resolve to now, without the version's content. */
async function currentTerms(orgId: string) {
  const pricing = await resolveOrgPricing(orgId, new Date());
  if (!pricing) return null;
  return {
    versionId: pricing.version.id,
    versionNumber: pricing.version.number,
    pinned: pricing.pinned,
    lateVersion: pricing.lateVersion,
    tierKey: pricing.tierKey,
    missingTierKey: pricing.missingTierKey,
    markupBps: pricing.markupBps,
    markupOverridden: pricing.markupOverridden,
    ownKeyFeeBps: pricing.ownKeyFeeBps,
  };
}

export const GET = withAdminAuth<{ id: string }>(async (_request, session, { params }) => {
  const { id } = validateQueryParams(new URLSearchParams(await params), orgIdParamSchema);
  try {
    const terms = await listOrgPricingTerms(id);
    return successResponse({
      orgId: id,
      terms,
      current: await currentTerms(id),
      mayChange: mayChangeOrgCommercialSettings(session.principal.credential),
    });
  } catch (error) {
    if (error instanceof PriceBookError) return priceBookErrorResponse(error);
    throw error;
  }
}, PRICE_BOOK_PLATFORM_ONLY);

export const POST = withAdminAuth<{ id: string }>(async (request, session, { params }) => {
  const log = await getRouteLogger(request);
  const { id } = validateQueryParams(new URLSearchParams(await params), orgIdParamSchema);
  refuseChargingWriteOutsideInstallOrg(session.principal.credential);
  const body = await validateRequestBody(request, addOrgPricingTermSchema);
  try {
    const term = await addOrgPricingTerm(id, body);
    const value =
      term.kind === 'version_pin' ? term.versionId : term.kind === 'tier' ? term.tierKey : term.bps;
    logAdminAction({
      userId: session.user.id,
      action: 'org.pricing_term.add',
      entityType: 'org',
      entityId: id,
      // The org changed, which a platform admin may do from outside it (t-1005).
      actingOrgId: id,
      // A term is a new row, never an edit: what it set, not a from/to pair
      // (the term it supersedes is the one listed before it).
      metadata: {
        termId: term.id,
        kind: term.kind,
        value,
        effectiveFrom: term.effectiveFrom.toISOString(),
        reason: term.reason,
      },
      clientIp: getClientIP(request),
    });
    log.info('Org pricing term added', {
      orgId: id,
      kind: term.kind,
      effectiveFrom: term.effectiveFrom.toISOString(),
      actorUserId: session.user.id,
    });
    // The term is written: a failure to resolve what it adds up to must not
    // answer an error, or the retry would append the same term again.
    const current = await currentTerms(id).catch((error: unknown) => {
      log.error('Org pricing terms could not be resolved after adding one', {
        orgId: id,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    });
    return successResponse({ term, current }, undefined, { status: 201 });
  } catch (error) {
    if (error instanceof PriceBookError) return priceBookErrorResponse(error);
    throw error;
  }
}, PRICE_BOOK_PLATFORM_ONLY);
