import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import { BlockedNames, type BlockedNameRow } from '@/components/admin/subdomains/blocked-names';
import {
  StaffSubdomainsTable,
  type StaffSubdomainRow,
} from '@/components/admin/subdomains/staff-subdomains-table';
import { API } from '@/lib/api/endpoints';
import { loadServerData } from '@/lib/api/server-load';
import { isMultiTenant } from '@/lib/tenancy/context';
import { parsePaginationMeta } from '@/lib/validations/common';
import { PageHeader } from '@/components/admin/page-parts/page-header';
import { SectionCard } from '@/components/admin/page-parts/section-card';
import { Note } from '@/components/admin/page-parts/note';

// English-only strings (#1450): a staff page stays English (§138), and reads
// from the catalogue so an app can reword the tenant.
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('englishOnly.staff.subdomains');
  return { title: 'Subdomains', description: t('metaDescription') };
}

/** The most names the queue shows at once: the list endpoint's page limit. */
const QUEUE_PAGE = 100;

/**
 * The review queue's first page, oldest first, and how many are waiting in
 * all. `null` when it could not be loaded (`loadServerData` logs it).
 */
async function getQueue(): Promise<{ rows: StaffSubdomainRow[]; total: number } | null> {
  const result = await loadServerData<StaffSubdomainRow[]>(
    `${API.ADMIN.SUBDOMAINS}?status=HELD_FOR_REVIEW&limit=${QUEUE_PAGE}`
  );
  if (!result.ok || !Array.isArray(result.data)) return null;
  const meta = parsePaginationMeta(result.meta);
  return { rows: result.data, total: meta?.total ?? result.data.length };
}

async function getBlocked(): Promise<BlockedNameRow[] | null> {
  const result = await loadServerData<{ blocked: BlockedNameRow[] }>(API.ADMIN.SUBDOMAINS_BLOCKED);
  return result.ok && Array.isArray(result.data?.blocked) ? result.data.blocked : null;
}

/**
 * Admin — Subdomains (§140 t-1137). Platform staff only.
 *
 * The names an app's name check sent to review, from every org, with approve
 * and refuse; and the names blocked from every org. A thin shell over
 * `GET /api/v1/admin/subdomains` and `GET …/blocked`, which decide who may
 * see and change them. Each org's own names, with revoke, are on its page
 * under Organisations. Subdomains are for `multi` installs, so at `single`
 * the page says so and the sidebar leaves it out. A list that cannot be
 * loaded says so in its place, never as an empty list.
 */
export default async function SubdomainsPage() {
  const t = await getTranslations('englishOnly.staff.subdomains');
  if (!isMultiTenant()) {
    return (
      <SectionCard as="div">
        <p className="text-muted-foreground text-sm">{t('singleTenant')}</p>
      </SectionCard>
    );
  }

  const [queue, blocked] = await Promise.all([getQueue(), getBlocked()]);

  return (
    <div className="space-y-6">
      <PageHeader description={t('intro')} />

      <SectionCard title="Awaiting review" description={t('reviewIntro')}>
        {queue ? (
          <>
            <StaffSubdomainsTable rows={queue.rows} showOrg empty="No names are awaiting review." />
            {queue.total > queue.rows.length && (
              <p className="text-muted-foreground mt-3 text-sm">
                Showing the oldest {queue.rows.length} of {queue.total}. Review these to see the
                rest.
              </p>
            )}
          </>
        ) : (
          <Note tone="warning" role="alert">
            The names awaiting review could not be loaded. Reload the page to try again.
          </Note>
        )}
      </SectionCard>

      <SectionCard title="Blocked names" description={t('blockedIntro')}>
        {blocked ? (
          <BlockedNames blocked={blocked} />
        ) : (
          <Note tone="warning" role="alert">
            The blocked names could not be loaded. Reload the page to try again.
          </Note>
        )}
      </SectionCard>
    </div>
  );
}
