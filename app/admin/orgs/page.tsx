import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import { OrgsTable, type OrgListItem } from '@/components/admin/orgs/orgs-table';
import { API } from '@/lib/api/endpoints';
import { requireServerData } from '@/lib/api/server-load';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { PageHeader } from '@/components/admin/page-parts/page-header';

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
      <PageHeader
        description={t('intro')}
        help={{
          title: t('helpTitle'),
          body: (
            <>
              <p>{t('helpTenant')}</p>
              <p className="mt-2">{t('helpOpen')}</p>
            </>
          ),
        }}
      />

      <OrgsTable orgs={orgs} installOrgId={INSTALL_ORG_ID} />
    </div>
  );
}
