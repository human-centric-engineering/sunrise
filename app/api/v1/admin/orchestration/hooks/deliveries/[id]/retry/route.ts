/**
 * Event Hook Delivery — Manual Retry
 *
 * POST /api/v1/admin/orchestration/hooks/deliveries/:id/retry
 *
 * Manually retries a failed or exhausted event-hook delivery.
 * Resets the attempt counter and re-dispatches. A delivery whose hook was
 * deleted is kept as a record and answers 409, as the webhook retry route
 * does: there is no current destination to send it to. So does one an
 * erasure stopped (t-793): what it would send is about the erased person.
 *
 * Authentication: Admin only.
 */

import { withAdminAuth } from '@/lib/auth/guards';
import { prisma } from '@/lib/db/client';
import { successResponse } from '@/lib/api/responses';
import { ConflictError, NotFoundError, ValidationError } from '@/lib/api/errors';
import { getClientIP } from '@/lib/security/ip';
import { retryHookDelivery } from '@/lib/orchestration/hooks/registry';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { cuidSchema } from '@/lib/validations/common';
import { requireTenantContext } from '@/lib/tenancy/context';

export const POST = withAdminAuth<{ id: string }>(async (request, session, { params }) => {
  const clientIP = getClientIP(request);

  const { id } = await params;
  if (!cuidSchema.safeParse(id).success) {
    throw new ValidationError('Invalid delivery ID format');
  }

  const delivery = await prisma.aiEventHookDelivery.findUnique({
    where: { id },
    select: { orgId: true, hookId: true, stoppedByErasure: true },
  });
  // Another org's delivery answers as missing, not as a conflict, so the
  // route does not confirm that its id exists (#1404).
  if (!delivery || delivery.orgId !== requireTenantContext().orgId) {
    throw new NotFoundError('Hook delivery not found');
  }
  if (delivery.hookId === null) {
    throw new ConflictError(
      'The hook that sent this delivery was deleted; the delivery is kept as a record and cannot be retried'
    );
  }
  if (delivery.stoppedByErasure) {
    throw new ConflictError(
      'This delivery was stopped because the person it concerns was erased; it is kept as a record and cannot be retried'
    );
  }

  const ok = await retryHookDelivery(id);
  // The row exists (read above) but cannot be retried now: its hook is
  // disabled or no longer a webhook, it is being sent now (pending, holding
  // its lease, #834), or it changed before the retry could reset it (a timer
  // or the tick claimed it, or an erasure settled it).
  if (!ok) {
    throw new ConflictError(
      'The delivery cannot be retried now: its hook is disabled, it is being sent now, or it changed while being retried'
    );
  }

  logAdminAction({
    userId: session.user.id,
    action: 'hook_delivery.retry',
    entityType: 'delivery',
    entityId: id,
    clientIp: clientIP,
  });

  return successResponse({ retried: true, deliveryId: id });
});
