import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import { OrgSubdomains, type OrgSubdomainsData } from '@/components/admin/domains/org-subdomains';
import { API } from '@/lib/api/endpoints';
import { loadServerData } from '@/lib/api/server-load';
import { requestActingOrg } from '@/lib/auth/admin-page-viewer';
import { isMultiTenant } from '@/lib/tenancy/context';
import { Note } from '@/components/admin/page-parts/note';
import { PageHeader } from '@/components/admin/page-parts/page-header';
import { SectionCard } from '@/components/admin/page-parts/section-card';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('admin.domains');
  return { title: t('metaTitle'), description: t('metaDescription') };
}

/**
 * Admin — Domains for the org being administered (§140 t-1137).
 *
 * Org-tier: the org's OWNER/ADMIN open it for the org they act in. A thin
 * shell over `GET /api/v1/orgs/[id]/subdomains`; the routes decide who may
 * claim, release and choose the primary, and the page adds no rule of its
 * own. Subdomains are for `multi` installs, so at `single` the page says so
 * and the sidebar leaves it out. A list that cannot be loaded says so in the
 * list's place, never as "no subdomains"; `loadServerData` logs the failure
 * (#518). The custom domains of t-1143 join this page.
 */
async function getSubdomains(orgId: string): Promise<OrgSubdomainsData | null> {
  const result = await loadServerData<OrgSubdomainsData>(API.ORGS.subdomains(orgId));
  return result.ok && Array.isArray(result.data?.subdomains) && Array.isArray(result.data.holds)
    ? result.data
    : null;
}

function Unavailable({ children }: { children: React.ReactNode }) {
  return (
    <SectionCard as="div">
      <p className="text-muted-foreground text-sm">{children}</p>
    </SectionCard>
  );
}

export default async function DomainsPage() {
  const org = await requestActingOrg();
  const t = await getTranslations('admin.domains');
  const data = org && isMultiTenant() ? await getSubdomains(org.id) : null;

  return (
    <div className="space-y-6">
      <PageHeader description={t('intro')} />

      {!isMultiTenant() ? (
        <Unavailable>{t('singleTenant')}</Unavailable>
      ) : !org ? (
        <Unavailable>{t('noOrg')}</Unavailable>
      ) : data ? (
        <OrgSubdomains orgId={org.id} data={data} />
      ) : (
        <Note tone="warning" role="alert">
          {t('loadFailed')}
        </Note>
      )}
    </div>
  );
}
