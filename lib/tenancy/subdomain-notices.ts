/**
 * Telling an org's owners that platform staff took away its primary
 * subdomain (§140 t-1136): one email each, in their language.
 *
 * Kept apart from `lib/tenancy/subdomains.ts` so the rules there do not load
 * the email stack, and so a test of those rules can replace this one call.
 *
 * @see emails/subdomain-primary-removed.tsx
 */

import { SubdomainPrimaryRemovedEmail } from '@/emails/subdomain-primary-removed';
import { prisma } from '@/lib/db/client';
import { emailLocaleForUser } from '@/lib/email/locale';
import { sendEmail } from '@/lib/email/send';
import { emailTranslator } from '@/lib/email/translate';
import { logger } from '@/lib/logging';
import { ORG_OWNER_ROLE } from '@/lib/tenancy/roles';

/** What the email needs to know about the name that went. */
export interface PrimaryRemoved {
  subdomainId: string;
  orgId: string;
  name: string;
  newPrimary: string | null;
}

/**
 * Email each of the org's owners. Throws when a send fails, so the caller
 * can log it; an org with no owner is logged and nobody is emailed.
 */
export async function emailOwnersPrimaryRemoved(removed: PrimaryRemoved): Promise<void> {
  const [org, owners] = await Promise.all([
    // `Org` and `OrgMembership` are system models: no tenant scope is needed.
    prisma.org.findUnique({ where: { id: removed.orgId }, select: { name: true } }),
    prisma.orgMembership.findMany({
      where: { orgId: removed.orgId, role: ORG_OWNER_ROLE },
      select: { user: { select: { id: true, email: true } } },
    }),
  ]);
  if (!org) return;
  if (owners.length === 0) {
    logger.warn('subdomains: an org whose primary was removed has no owner to tell', {
      orgId: removed.orgId,
    });
    return;
  }
  const failed: string[] = [];
  for (const { user } of owners) {
    const where = await emailLocaleForUser(user.id, { orgId: removed.orgId });
    const props = {
      orgName: org.name,
      removed: removed.name,
      newPrimary: removed.newPrimary,
      ...where,
    };
    const result = await sendEmail({
      to: user.email,
      subject: emailTranslator(where, 'emails.subdomainPrimaryRemoved')('subject', {
        org: org.name,
        removed: removed.name,
      }),
      react: SubdomainPrimaryRemovedEmail(props),
      idempotencyKey: `subdomain-primary-removed:${removed.subdomainId}:${user.id}`,
    });
    if (!result.success) failed.push(user.id);
  }
  if (failed.length > 0) {
    throw new Error(`The notice could not be emailed to ${failed.length} owner(s)`);
  }
}
