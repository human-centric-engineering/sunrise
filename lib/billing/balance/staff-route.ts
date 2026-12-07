/**
 * What the three staff routes that change a balance share (§144 t-1216):
 * guard, refuse from outside the install org, validate, act, audit, answer.
 */

import type { NextRequest } from 'next/server';
import type { z } from 'zod';

import { getRouteLogger } from '@/lib/api/context';
import { successResponse } from '@/lib/api/responses';
import { validateQueryParams, validateRequestBody } from '@/lib/api/validation';
import { withAdminAuth } from '@/lib/auth/guards';
import { BalanceError } from '@/lib/billing/balance/debit';
import type { StaffActResult } from '@/lib/billing/balance/staff';
import { toWire } from '@/lib/billing/balance/wire';
import {
  PRICE_BOOK_PLATFORM_ONLY,
  refuseChargingWriteOutsideInstallOrg,
} from '@/lib/billing/price-book-routes';
import { balanceErrorResponse } from '@/lib/billing/route-errors';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { getClientIP } from '@/lib/security/ip';
import { orgIdParamSchema } from '@/lib/validations/tenancy';

/**
 * A `POST` handler that validates the body with `schema`, runs `act` on the
 * org the URL names, audits it as `action` with what `audit` picks from the
 * body, and answers 201 with what it did. Platform admin only, from the
 * install org (`mayChangeOrgCommercialSettings`), as assigning a plan is.
 */
export function staffBalanceRoute<T>(spec: {
  action: string;
  logLine: string;
  schema: z.ZodSchema<T>;
  act: (orgId: string, body: T) => Promise<StaffActResult>;
  audit: (body: T) => Record<string, unknown>;
}): (request: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<Response> {
  return withAdminAuth<{ id: string }>(async (request, session, { params }) => {
    const log = await getRouteLogger(request);
    const { id } = validateQueryParams(new URLSearchParams(await params), orgIdParamSchema);
    refuseChargingWriteOutsideInstallOrg(session.principal.credential);
    const body = await validateRequestBody(request, spec.schema);
    try {
      const result = await spec.act(id, body);
      logAdminAction({
        userId: session.user.id,
        action: spec.action,
        entityType: 'org',
        entityId: id,
        // The org changed, which a platform admin may do from outside it (t-1005).
        actingOrgId: id,
        metadata: toWire({ ...spec.audit(body), ...result }),
        clientIp: getClientIP(request),
      });
      log.info(spec.logLine, { orgId: id, lotId: result.lotId, actorUserId: session.user.id });
      return successResponse(toWire(result), undefined, { status: 201 });
    } catch (error) {
      if (error instanceof BalanceError) return balanceErrorResponse(error);
      throw error;
    }
  }, PRICE_BOOK_PLATFORM_ONLY);
}
