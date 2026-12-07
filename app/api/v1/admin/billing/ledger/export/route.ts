/**
 * The prepaid ledger as a CSV, for the accountant (§144 t-1222,
 * `.context/billing/prepaid-balances.md#reading-the-ledger-export`)
 *
 * GET /api/v1/admin/billing/ledger/export?from=&to=&orgId= — every ledger
 * entry whose `occurredAt` is in `[from, to)` (UTC), for every org (an erased
 * org's included, with its id and name blank) or the one `orgId` names, one
 * row per entry with the lot it drew from or made. Streamed: the file is
 * written a page at a time as it downloads.
 *
 * Platform admin only. Audited (`billing.ledger.export`): who, the range,
 * and every org or which. 409 `ai_charging_off` until the app chooses a way
 * to charge. Its own export sub-cap (`export:ledger:user:<id>`) on top of the
 * admin section's.
 */

import { getRouteLogger } from '@/lib/api/context';
import { validateQueryParams } from '@/lib/api/validation';
import { withAdminAuth } from '@/lib/auth/guards';
import { csvResponse, csvStream } from '@/lib/billing/balance/csv';
import {
  LEDGER_EXPORT_COLUMNS,
  ledgerExportFilename,
  ledgerExportPages,
} from '@/lib/billing/balance/ledger-export';
import { aiCharging } from '@/lib/billing/plans';
import { PriceBookError } from '@/lib/billing/price-book';
import { PRICE_BOOK_PLATFORM_ONLY } from '@/lib/billing/price-book-routes';
import { priceBookErrorResponse } from '@/lib/billing/route-errors';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { getClientIP } from '@/lib/security/ip';
import { createRateLimitResponse, exportLimiter } from '@/lib/security/rate-limit';
import { billingExportQuerySchema } from '@/lib/validations/balance';

export const GET = withAdminAuth(async (request, session) => {
  const charging = aiCharging();
  if (!charging) {
    return priceBookErrorResponse(
      new PriceBookError(
        'AI_CHARGING_OFF',
        'The app does not charge for AI use, so there is no ledger'
      )
    );
  }
  const query = validateQueryParams(new URL(request.url).searchParams, billingExportQuerySchema);
  // After the query is valid, so a mistyped date does not spend the cap.
  const rl = exportLimiter.check(`export:ledger:user:${session.user.id}`);
  if (!rl.success) return createRateLimitResponse(rl);
  const filter = {
    from: query.from,
    to: query.to,
    ...(query.orgId !== undefined ? { orgId: query.orgId } : {}),
  };
  const log = await getRouteLogger(request);

  logAdminAction({
    userId: session.user.id,
    action: 'billing.ledger.export',
    entityType: 'billing_ledger',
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

  const body = csvStream(LEDGER_EXPORT_COLUMNS, ledgerExportPages(filter, charging), (outcome) => {
    if (outcome.error === null) {
      log.info('Ledger export written', {
        orgId: query.orgId ?? null,
        rows: outcome.rows,
        actorUserId: session.user.id,
      });
    }
  });
  return csvResponse(body, ledgerExportFilename(filter));
}, PRICE_BOOK_PLATFORM_ONLY);
