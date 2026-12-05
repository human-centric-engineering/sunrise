import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import { OrgsTable, type OrgListItem } from '@/components/admin/orgs/orgs-table';
import { FieldHelp } from '@/components/ui/field-help';
import { API } from '@/lib/api/endpoints';
import { requireServerData } from '@/lib/api/server-load';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';

// English-only strings (#1450): a staff page stays English (§138), and reads
// from the catalogue so an app can reword the tenant.
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('englishOnly.staff.orgs');
  return { title: t('metaTitle'), description: t('metaDescription') };
}

/**
 * Admin — Organisations list (§120 t-745).
 *
 * Thin server shell over `GET /api/v1/admin/orgs`, the enriched list. The
 * admin tree is platform-admin only, and so is the route. A failed load
 * throws to the admin error boundary rather than rendering the table's empty
 * state (#518).
 */
async function getOrgs(): Promise<OrgListItem[]> {
  const { data } = await requireServerData<{ orgs: OrgListItem[] }>(API.ADMIN.ORGS);
  return Array.isArray(data?.orgs) ? data.orgs : [];
}

export default async function OrgsPage() {
  const orgs = await getOrgs();
  const t = await getTranslations('englishOnly.staff.orgs');

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">
          {t('title')}{' '}
          <FieldHelp title={t('helpTitle')}>
            <p>{t('helpTenant')}</p>
            <p className="mt-2">{t('helpOpen')}</p>
          </FieldHelp>
        </h1>
        <p className="text-muted-foreground text-sm">{t('intro')}</p>
      </header>

      <OrgsTable orgs={orgs} installOrgId={INSTALL_ORG_ID} />
    </div>
  );
}
