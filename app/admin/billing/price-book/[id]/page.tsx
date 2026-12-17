import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';

import { PriceBookEditor } from '@/components/admin/billing/price-book/price-book-editor';
import { PriceBookUnavailable } from '@/components/admin/billing/price-book/price-book-unavailable';
import {
  readWireContent,
  type PriceBookListView,
  type PriceBookVersionView,
} from '@/components/admin/billing/price-book/price-book-view';
import { PublishedPriceBook } from '@/components/admin/billing/price-book/published-price-book';
import { BreadcrumbLabel } from '@/components/admin/breadcrumb-context';
import { SharedSettingsReadOnlyNotice } from '@/components/admin/shared-settings-access';
import { API } from '@/lib/api/endpoints';
import { loadServerData } from '@/lib/api/server-load';
import { publishedVersionStatuses } from '@/lib/billing/price-book-diff';
import { SectionCard } from '@/components/admin/page-parts/section-card';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('englishOnly.staff.priceBook');
  return { title: t('title'), description: t('intro') };
}

// A 404 is answered with notFound(), not logged as a failed load.
const EXPECTED = [400, 403, 404, 409] as const;

/** A published version's content, for comparing with; null when it cannot be read. */
async function contentOf(id: string) {
  const result = await loadServerData<PriceBookVersionView>(API.ADMIN.priceBookVersion(id));
  return result.ok ? readWireContent(result.data.content) : null;
}

/**
 * Admin — one price list version (§144 t-1223, designs C2 to C4). Platform
 * staff only, as the list is.
 *
 * Over `GET /api/v1/admin/billing/price-book/[id]` and the list (how the app
 * charges, and the other versions). The draft opens in the editor, compared
 * with the latest published version it started from; a published version
 * is shown read only, compared with the one before it.
 */
export default async function PriceBookVersionPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const t = await getTranslations('englishOnly.staff.priceBook');
  const [one, list] = await Promise.all([
    loadServerData<PriceBookVersionView>(API.ADMIN.priceBookVersion(id), { expected: EXPECTED }),
    loadServerData<PriceBookListView>(API.ADMIN.PRICE_BOOK, { expected: EXPECTED }),
  ]);
  // A malformed id identifies nothing, as a missing one does.
  if (!one.ok && (one.failure.kind === 'not_found' || one.failure.status === 400)) notFound();
  const crumbs = <BreadcrumbLabel segment="price-book" label={t('title')} />;
  if (!one.ok || !list.ok) {
    const failure = !one.ok ? one.failure : !list.ok ? list.failure : null;
    return (
      <>
        {crumbs}
        {failure && <PriceBookUnavailable failure={failure} />}
      </>
    );
  }

  const version = one.data;
  const { charging, mayChange } = list.data;
  const content = readWireContent(version.content);
  const published = list.data.versions
    .filter((row) => row.status === 'PUBLISHED' && row.number !== null)
    .sort((a, b) => (b.number ?? 0) - (a.number ?? 0));
  const label =
    version.status === 'DRAFT'
      ? t('versions.draft')
      : t('versions.versionN', { number: version.number ?? 0 });

  if (content === null) {
    return (
      <>
        {crumbs}
        <BreadcrumbLabel segment={id} label={label} />
        <SectionCard as="div">
          <p className="text-destructive text-sm" role="alert">
            {t('unavailable.unreadable')}
          </p>
        </SectionCard>
      </>
    );
  }

  if (version.status === 'DRAFT') {
    const latest = published[0] ?? null;
    const baseContent = latest ? await contentOf(latest.id) : null;
    return (
      <div className="space-y-4">
        {crumbs}
        <BreadcrumbLabel segment={id} label={label} />
        {!mayChange && <SharedSettingsReadOnlyNotice reason={t('readOnly')} />}
        <PriceBookEditor
          draftId={version.id}
          content={content}
          charging={charging}
          base={
            // The number and date name the version this one follows even when
            // its content cannot be read; only the comparison is lost then.
            latest?.number && latest.effectiveFrom
              ? { number: latest.number, effectiveFrom: latest.effectiveFrom, content: baseContent }
              : null
          }
          problems={version.publishProblems ?? []}
          modelsWithoutRate={version.modelsWithoutRate}
          savedAt={version.updatedAt}
          mayChange={mayChange}
        />
      </div>
    );
  }

  const row = published.find((entry) => entry.id === version.id);
  const before = published.find((entry) => entry.number === (version.number ?? 0) - 1) ?? null;
  const previousContent = before ? await contentOf(before.id) : null;
  const statuses = publishedVersionStatuses(published, new Date());
  const inForce = published.find((entry) => statuses.get(entry.id)?.kind === 'in_force') ?? null;
  return (
    <div className="space-y-4">
      {crumbs}
      <BreadcrumbLabel segment={id} label={label} />
      <PublishedPriceBook
        version={{
          number: version.number ?? 0,
          effectiveFrom: version.effectiveFrom ?? version.createdAt,
          publishedAt: version.publishedAt,
          publishedByName: row?.publishedByName ?? null,
          note: version.note,
        }}
        status={statuses.get(version.id)}
        content={content}
        charging={charging}
        previous={
          before?.number && previousContent
            ? { number: before.number, content: previousContent }
            : null
        }
        inForceNow={inForce?.number ? { id: inForce.id, number: inForce.number } : null}
      />
    </div>
  );
}
