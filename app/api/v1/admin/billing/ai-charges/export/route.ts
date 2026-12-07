/**
 * What was reported for AI use billed after the period, with the entries
 * behind it, as a CSV (§144 t-1221,
 * `.context/billing/prepaid-balances.md#postpaid`)
 *
 * GET /api/v1/admin/billing/ai-charges/export?from=&to=&orgId= — every
 * `ai_charge_minor` usage report whose period starts in `[from, to)` (UTC),
 * for every org or the one `orgId` names: a `report` row (what was counted,
 * the excess reported, its status) followed by an `entry` row for each
 * charge the count took. Streamed through the billing exports' CSV writer
 * (t-1222).
 *
 * Platform admin only. Audited (`billing.ai_charges.export`): who, the
 * range, and every org or which. 409 `ai_charging_off` until the app chooses
 * a way to charge, and `not_postpaid` under a prepaid way, which reports
 * nothing. Its own export sub-cap (`export:ai-charges:user:<id>`).
 */

import { getRouteLogger } from '@/lib/api/context';
import { errorResponse } from '@/lib/api/responses';
import { validateQueryParams } from '@/lib/api/validation';
import { withAdminAuth } from '@/lib/auth/guards';
import {
  AI_CHARGES_EXPORT_COLUMNS,
  aiChargesExportFilename,
  aiChargesExportPages,
} from '@/lib/billing/balance/ai-charges-export';
import { csvResponse, csvStream } from '@/lib/billing/balance/csv';
import { aiCharging } from '@/lib/billing/plans';
import { PRICE_BOOK_PLATFORM_ONLY } from '@/lib/billing/price-book-routes';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { getClientIP } from '@/lib/security/ip';
import { createRateLimitResponse, exportLimiter } from '@/lib/security/rate-limit';
import { billingExportQuerySchema } from '@/lib/validations/balance';

export const GET = withAdminAuth(async (request, session) => {
  const charging = aiCharging();
  if (!charging || charging.way !== 'postpaid') {
    return errorResponse(
      charging
        ? 'The app bills AI use from a prepaid balance, so nothing is reported after the period'
        : 'The app does not charge for AI use',
      {
        code: 'CONFLICT',
        status: 409,
        details: { reason: charging ? 'not_postpaid' : 'ai_charging_off' },
      }
    );
  }
  const query = validateQueryParams(new URL(request.url).searchParams, billingExportQuerySchema);
  // After the query is valid, so a mistyped date does not spend the cap.
  const rl = exportLimiter.check(`export:ai-charges:user:${session.user.id}`);
  if (!rl.success) return createRateLimitResponse(rl);
  const filter = {
    from: query.from,
    to: query.to,
    ...(query.orgId !== undefined ? { orgId: query.orgId } : {}),
  };
  const log = await getRouteLogger(request);

  logAdminAction({
    userId: session.user.id,
    action: 'billing.ai_charges.export',
    entityType: 'billing_usage_report',
    entityId: query.orgId ?? null,
    ...(query.orgId !== undefined ? { actingOrgId: query.orgId } : {}),
    metadata: {
      from: query.from.toISOString(),
      to: query.to.toISOString(),
      scope: query.orgId === undefined ? 'all_orgs' : 'one_org',
      orgId: query.orgId ?? null,
    },
    clientIp: getClientIP(request),
  });

  const body = csvStream(AI_CHARGES_EXPORT_COLUMNS, aiChargesExportPages(filter), (outcome) => {
    if (outcome.error === null) {
      log.info('AI charges export written', {
        orgId: query.orgId ?? null,
        rows: outcome.rows,
        actorUserId: session.user.id,
      });
    }
  });
  return csvResponse(body, aiChargesExportFilename(filter));
}, PRICE_BOOK_PLATFORM_ONLY);
