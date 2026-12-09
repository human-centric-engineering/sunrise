import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import { PriceBookUnavailable } from '@/components/admin/billing/price-book/price-book-unavailable';
import {
  readWireContent,
  type PriceBookListView,
  type PriceBookVersionView,
} from '@/components/admin/billing/price-book/price-book-view';
import { PriceBookVersions } from '@/components/admin/billing/price-book/price-book-versions';
import { BreadcrumbLabel } from '@/components/admin/breadcrumb-context';
import { SharedSettingsReadOnlyNotice } from '@/components/admin/shared-settings-access';
import { API } from '@/lib/api/endpoints';
import { loadServerData } from '@/lib/api/server-load';
import { diffPriceBooks } from '@/lib/billing/price-book-diff';

// English-only (#1450): a staff page stays English (§138), read from the
// catalogue so an app can reword it.
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('englishOnly.staff.priceBook');
  return { title: t('title'), description: t('intro') };
}

/** The statuses the routes answer that the page says in words rather than logs. */
const EXPECTED = [403, 409] as const;

/**
 * How many values the draft changes from the latest published version, from
 * the two versions' content (two requests, whatever the number of versions).
 * `null` when either cannot be read.
 */
async function draftChangeCount(draftId: string, latestId: string): Promise<number | null> {
  const [draft, latest] = await Promise.all([
    loadServerData<PriceBookVersionView>(API.ADMIN.priceBookVersion(draftId), {
      expected: EXPECTED,
    }),
    loadServerData<PriceBookVersionView>(API.ADMIN.priceBookVersion(latestId), {
      expected: EXPECTED,
    }),
  ]);
  if (!draft.ok || !latest.ok) return null;
  const after = readWireContent(draft.data.content);
  const before = readWireContent(latest.data.content);
  return after && before ? diffPriceBooks(before, after).length : null;
}

/**
 * Admin — Price list (§144 t-1223, design C1). Platform staff only: the
 * page is on no org-tier list, so the admin gate admits a platform admin and
 * nobody else, and every route under it is platform admin only.
 *
 * A thin shell over `GET /api/v1/admin/billing/price-book`: every version,
 * the draft first, with how many orgs each holds. While the app has not
 * chosen a way to charge for AI the routes answer `ai_charging_off`, and the
 * page says so in its place.
 */
export default async function PriceBookPage() {
  const t = await getTranslations('englishOnly.staff.priceBook');
  const list = await loadServerData<PriceBookListView>(API.ADMIN.PRICE_BOOK, {
    expected: EXPECTED,
  });
  if (!list.ok) {
    return (
      <>
        <BreadcrumbLabel segment="price-book" label={t('title')} />
        <PriceBookUnavailable failure={list.failure} />
      </>
    );
  }

  const { versions, mayChange } = list.data;
  const draft = versions.find((version) => version.status === 'DRAFT');
  const latest = versions
    .filter((version) => version.status === 'PUBLISHED')
    .reduce<(typeof versions)[number] | null>(
      (best, version) =>
        best === null || (version.number ?? 0) > (best.number ?? 0) ? version : best,
      null
    );
  const count = draft && latest ? await draftChangeCount(draft.id, latest.id) : null;

  return (
    <div className="space-y-4">
      <BreadcrumbLabel segment="price-book" label={t('title')} />
      {!mayChange && <SharedSettingsReadOnlyNotice reason={t('readOnly')} />}
      <PriceBookVersions
        versions={versions}
        mayChange={mayChange}
        draftChangeCount={count}
        now={new Date()}
      />
    </div>
  );
}
