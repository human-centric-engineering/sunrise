/**
 * Whether this viewer may change an org's billing, as the balance and top-up
 * views tell the page (§144 t-1219).
 *
 * The answer is {@link assertMayChangeBilling}'s, asked rather than restated,
 * exactly as the plan's read asks it (`lib/billing/org-billing.ts`): the
 * screens show buy buttons and top-up controls when this says yes, and never
 * test a role themselves, so a fork that answers the question differently
 * changes no screen. The routes that buy or set top-up ask it again when
 * they are called.
 */

import { ConflictError, ForbiddenError } from '@/lib/api/errors';
import type { AuthenticatedSession } from '@/lib/auth/guards';
import { assertMayChangeBilling } from '@/lib/billing/org-access';
import { prisma } from '@/lib/db/client';

/**
 * Whether {@link assertMayChangeBilling} lets this session change the org's
 * billing. Only its refusals mean no; anything else it throws is a fault, and
 * is thrown on rather than shown as a read-only page.
 */
export function viewerMayChangeBilling(session: AuthenticatedSession, orgId: string): boolean {
  try {
    assertMayChangeBilling(session, orgId);
    return true;
  } catch (error) {
    if (error instanceof ForbiddenError || error instanceof ConflictError) return false;
    throw error;
  }
}

/**
 * The name of whoever agreed to an org's automatic top-up, for "Priya Nair
 * agreed on …" (t-1219). `null` for no consent, or an account erased since:
 * the consent's text stays, its agreer goes (`TopUpConsent.userId` is SetNull).
 */
export async function consentAgreedBy(userId: string | null): Promise<string | null> {
  if (userId === null) return null;
  // `User` is not tenant-scoped.
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
  return user?.name ?? null;
}
