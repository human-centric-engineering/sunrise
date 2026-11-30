'use client';

/**
 * ActingOrgLabel: "Acting in <org>", shown at `TENANCY_MODE=multi` on org-tier
 * admin pages only (§111 t-813).
 *
 * Everything on an org-tier page is that org's, so the label names it. A
 * platform page (Users, Organisations) is install-wide, and naming an org
 * there would read as a filter it does not apply, so the label renders
 * nothing on one. It reads the pathname itself, so it stays right across
 * in-app navigation.
 *
 * `AdminHeader` renders it. A fork's admin band that carries the header's
 * actions (`adminBandCarriesHeaderActions` in `components/brand/admin-band.tsx`)
 * renders it instead, passing on the `orgName` and `orgTierPages` the layout
 * gave the band.
 */

import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Building2 } from 'lucide-react';
import { adminPageTier } from '@/lib/auth/admin-tier';

export interface ActingOrgLabelProps {
  /** The org being acted in; the layout gives it at `multi` only. */
  orgName?: string;
  /** Every org-tier page pattern, core's and the fork's, as the layout read them. */
  orgTierPages: readonly string[];
}

export function ActingOrgLabel({ orgName, orgTierPages }: ActingOrgLabelProps) {
  const t = useTranslations('admin.shell');
  const pathname = usePathname();

  if (!orgName || adminPageTier(pathname, orgTierPages) !== 'org') return null;

  return (
    <p className="text-muted-foreground flex items-center gap-1.5 text-sm">
      <Building2 className="h-4 w-4" aria-hidden="true" />
      <span>
        {t.rich('actingIn', {
          org: orgName,
          strong: (chunks) => <span className="text-foreground font-medium">{chunks}</span>,
        })}
      </span>
    </p>
  );
}
