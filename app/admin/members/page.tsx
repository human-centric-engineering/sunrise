import type { Metadata } from 'next';
import Link from 'next/link';
import { getTranslations } from 'next-intl/server';

import { PageHeader } from '@/components/admin/page-parts/page-header';
import { SectionCard } from '@/components/admin/page-parts/section-card';
import { Note } from '@/components/admin/page-parts/note';
import { ACCESS_EXPLAINER_PAGE } from '@/lib/auth/admin-tier';
import { MemberInviteForm } from '@/components/admin/members/member-invite-form';
import { MembersTable, type OrgMember } from '@/components/admin/members/members-table';
import type { GrantableTier } from '@/components/admin/members/tier-checklist';
import { API } from '@/lib/api/endpoints';
import { loadServerData } from '@/lib/api/server-load';
import { requestActingOrg, requestPrincipal } from '@/lib/auth/admin-page-viewer';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('admin.members');
  return { title: t('metaTitle'), description: t('metaDescription') };
}

/**
 * Admin — Members of the org being administered (§111 t-813).
 *
 * Org-tier: an org OWNER/ADMIN opens it for the org they act in, and a
 * platform admin sees it for whichever org they are in. Users (install-wide)
 * and Organisations stay the platform's. A thin shell over
 * `GET /api/v1/orgs/[id]/members`. The members routes and the invitations
 * route decide who may do what, and this page adds no rule of its own.
 * A roster that cannot be loaded says so in the table's place, never as an
 * empty roster; `loadServerData` logs the failure (#518).
 */
async function getMembers(
  orgId: string
): Promise<{ members: OrgMember[]; grantableTiers: GrantableTier[] } | null> {
  const result = await loadServerData<{ members: OrgMember[]; grantableTiers?: GrantableTier[] }>(
    API.ORGS.members(orgId)
  );
  if (!result.ok || !Array.isArray(result.data?.members)) return null;
  // The named tiers an org admin may grant here (t-1123): none, unless the
  // app registered one, and then the invite form and the roster offer them.
  const grantableTiers = Array.isArray(result.data.grantableTiers)
    ? result.data.grantableTiers
    : [];
  return { members: result.data.members, grantableTiers };
}

export default async function MembersPage() {
  const [org, entry] = await Promise.all([requestActingOrg(), requestPrincipal()]);
  const roster = org ? await getMembers(org.id) : null;
  const [t, tAccess] = await Promise.all([
    getTranslations('admin.members'),
    getTranslations('admin.access.page'),
  ]);

  return (
    <div className="space-y-6">
      <PageHeader
        description={t('intro')}
        links={[{ label: tAccess('linkAction'), href: ACCESS_EXPLAINER_PAGE }]}
      />

      {!org ? (
        <SectionCard as="div">
          <p className="text-muted-foreground text-sm">{t('noOrg')}</p>
        </SectionCard>
      ) : (
        <>
          {org.id === INSTALL_ORG_ID && (
            <Note>
              {t.rich('installOrgNote', {
                link: (chunks) => (
                  <Link href="/admin/users" className="underline">
                    {chunks}
                  </Link>
                ),
              })}
            </Note>
          )}
          <MemberInviteForm orgId={org.id} grantableTiers={roster?.grantableTiers ?? []} />
          {roster ? (
            <MembersTable
              orgId={org.id}
              members={roster.members}
              currentUserId={entry?.principal.userId ?? null}
              grantableTiers={roster.grantableTiers}
            />
          ) : (
            <Note tone="warning" role="alert">
              {t('loadFailed')}
            </Note>
          )}
        </>
      )}
    </div>
  );
}
