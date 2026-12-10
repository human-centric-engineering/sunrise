/**
 * An org's AI charges this period, under postpaid (§144 t-1219)
 *
 * GET /api/v1/orgs/[id]/billing/ai-use?limit= — the billing currency, the
 *     period (the subscription's, or this UTC month with
 *     `fromSubscription: false` when it has none), what has been charged so
 *     far before tax (`chargedMicros` exact, `chargedMinor` as the invoice
 *     will count it), and the newest charges in the period (at most `limit`,
 *     default 20, at most 100), each with its amount, a label, when, and the
 *     period's total so far after it. Amounts are decimal strings.
 *
 * **Never carries vendor cost, a markup, a tier's rate or `microsPerUsd`**
 * (owner ruling, 2026-12-06). What the balance route is under a prepaid way,
 * this is under postpaid.
 *
 * Admission is the policy's, as for the org's billing (`org.billing`): its
 * OWNER and ADMIN while acting in it, and a platform admin. 409
 * `ai_charging_off` until the app chooses a way to charge, `not_postpaid`
 * under a prepaid way; 404 for an org that does not exist.
 */

import { z } from 'zod';

import { withAuth } from '@/lib/auth/guards';
import { NotFoundError } from '@/lib/api/errors';
import { successResponse } from '@/lib/api/responses';
import { validateQueryParams } from '@/lib/api/validation';
import { orgPeriodChargesView, MAX_RECENT_CHARGES } from '@/lib/billing/balance/period-charges';
import { toWire } from '@/lib/billing/balance/wire';
import { billingGuard } from '@/lib/billing/org-access';
import { prisma } from '@/lib/db/client';
import { orgIdParamSchema } from '@/lib/validations/tenancy';

const RESOURCE = billingGuard<{ id: string }>(
  'The policy admitted the caller to the billing of the org the URL names, and the handler reads that org’s AI charges only.'
);

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_RECENT_CHARGES).default(20),
});

export const GET = withAuth<{ id: string }>(async (request, _session, { params }) => {
  const { id } = validateQueryParams(new URLSearchParams(await params), orgIdParamSchema);
  const { limit } = validateQueryParams(new URL(request.url).searchParams, querySchema);
  // `Org` is a system model, so this read needs no tenant scope.
  const org = await prisma.org.findUnique({ where: { id }, select: { id: true } });
  if (!org) throw new NotFoundError('Organisation not found');
  return successResponse(toWire(await orgPeriodChargesView(id, limit)));
}, RESOURCE);
