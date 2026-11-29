import type { Metadata } from 'next';

import { BlockedNames, type BlockedNameRow } from '@/components/admin/subdomains/blocked-names';
import {
  StaffSubdomainsTable,
  type StaffSubdomainRow,
} from '@/components/admin/subdomains/staff-subdomains-table';
import { API } from '@/lib/api/endpoints';
import { loadServerData } from '@/lib/api/server-load';
import { isMultiTenant } from '@/lib/tenancy/context';
import { parsePaginationMeta } from '@/lib/validations/common';

export const metadata: Metadata = {
  title: 'Subdomains',
  description: 'Subdomain names awaiting review, and names blocked from every organisation.',
};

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
  if (!isMultiTenant()) {
    return (
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold">Subdomains</h1>
        <p className="text-muted-foreground text-sm">
          Subdomains are for installs with more than one organisation. This install has one.
        </p>
      </div>
    );
  }

  const [queue, blocked] = await Promise.all([getQueue(), getBlocked()]);

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Subdomains</h1>
        <p className="text-muted-foreground text-sm">
          Names organisations claimed that the app&apos;s name check sent to review, and names no
          organisation may claim. To revoke one organisation&apos;s name, open it under
          Organisations.
        </p>
      </header>

      <section className="space-y-3">
        <h2 className="text-lg font-medium">Awaiting review</h2>
        <p className="text-muted-foreground text-sm">
          A name awaiting review counts against its organisation&apos;s limit but does not open its
          pages. Approving makes it live, and primary if the organisation has no other name.
          Refusing frees it.
        </p>
        {queue ? (
          <>
            <StaffSubdomainsTable rows={queue.rows} showOrg empty="No names are awaiting review." />
            {queue.total > queue.rows.length && (
              <p className="text-muted-foreground text-sm">
                Showing the oldest {queue.rows.length} of {queue.total}. Review these to see the
                rest.
              </p>
            )}
          </>
        ) : (
          <p role="alert" className="text-destructive text-sm">
            The names awaiting review could not be loaded. Reload the page to try again.
          </p>
        )}
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-medium">Blocked names</h2>
        <p className="text-muted-foreground text-sm">No organisation can claim a blocked name.</p>
        {blocked ? (
          <BlockedNames blocked={blocked} />
        ) : (
          <p role="alert" className="text-destructive text-sm">
            The blocked names could not be loaded. Reload the page to try again.
          </p>
        )}
      </section>
    </div>
  );
}
