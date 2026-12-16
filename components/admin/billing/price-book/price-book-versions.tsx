/**
 * PriceBookVersions — every price list version (§144 t-1223, design C1).
 *
 * No `'use client'`: it renders on the server from the list route's answer.
 * The draft is a card on top (who started it, from which version, when it
 * was last saved, how many values differ), then the published versions,
 * newest first, each opening the version: its status, when it is in force
 * from, who published it, its note and how many orgs are pinned to it.
 * Before anything is published it says AI use cannot be charged yet.
 */

import Link from 'next/link';
import { useTranslations } from 'next-intl';

import {
  DeleteDraftButton,
  StartDraftButton,
} from '@/components/admin/billing/price-book/draft-actions';
import { VersionStatusBadge } from '@/components/admin/billing/price-book/version-status-badge';
import {
  priceBookVersionHref,
  type StaffVersionRow,
} from '@/components/admin/billing/price-book/price-book-view';
import { Badge } from '@/components/ui/badge';
import { ClientDate } from '@/components/ui/client-date';
import { publishedVersionStatuses } from '@/lib/billing/price-book-diff';
import { PageHeader } from '@/components/admin/page-parts/page-header';
import { SectionCard } from '@/components/admin/page-parts/section-card';
import { TableCard } from '@/components/admin/page-parts/table-card';

export interface PriceBookVersionsProps {
  versions: readonly StaffVersionRow[];
  mayChange: boolean;
  /** How many values the draft changes from the version it started from; null when not known. */
  draftChangeCount: number | null;
  now: Date;
}

export function PriceBookVersions({
  versions,
  mayChange,
  draftChangeCount,
  now,
}: PriceBookVersionsProps) {
  const t = useTranslations('englishOnly.staff.priceBook');
  const draft = versions.find((version) => version.status === 'DRAFT') ?? null;
  const published = versions
    .filter((version) => version.status === 'PUBLISHED')
    .sort((a, b) => (b.number ?? 0) - (a.number ?? 0));
  const latest = published[0] ?? null;
  const statuses = publishedVersionStatuses(published, now);

  return (
    <div className="space-y-6">
      <PageHeader
        description={t('intro')}
        action={
          draft || published.length > 0 ? (
            <StartDraftButton
              draftExists={draft !== null}
              mayChange={mayChange}
              variant="outline"
            />
          ) : undefined
        }
      />

      {draft && (
        <div data-testid="draft-card">
          <SectionCard
            titleId="pb-draft"
            className="border-primary/60"
            title={
              <span className="flex items-center gap-2">
                {t('versions.draft')}
                <Badge variant="secondary">{t('status.notPublished')}</Badge>
              </span>
            }
            action={
              <div className="flex flex-wrap gap-2">
                <Link
                  href={priceBookVersionHref(draft.id)}
                  className="bg-primary text-primary-foreground hover:bg-primary/90 inline-flex h-9 items-center rounded-md px-4 text-sm font-medium"
                >
                  {mayChange ? t('versions.editDraft') : t('versions.viewDraft')}
                </Link>
                <DeleteDraftButton draftId={draft.id} mayChange={mayChange} />
              </div>
            }
          >
            <div className="space-y-1 text-sm">
              <p>
                {latest?.number
                  ? t('versions.startedFrom', { number: latest.number })
                  : t('versions.startedEmpty')}{' '}
                {draft.startedByName && t('versions.startedBy', { name: draft.startedByName })}{' '}
                {t('versions.startedOn')} <ClientDate date={draft.createdAt} />.{' '}
                {t('versions.lastSaved')} <ClientDate date={draft.updatedAt} showTime />.
              </p>
              <p className="text-muted-foreground">
                {draftChangeCount !== null &&
                  latest?.number &&
                  `${t('versions.changeCount', { count: draftChangeCount, number: latest.number })} `}
                {t('versions.nothingReadsDraft')}
              </p>
            </div>
          </SectionCard>
        </div>
      )}

      {published.length === 0 ? (
        <div data-testid="nothing-published">
          <SectionCard as="div">
            <div className="space-y-3">
              <p className="text-sm font-medium">{t('versions.nonePublished')}</p>
              {!draft && <StartDraftButton draftExists={false} mayChange={mayChange} />}
            </div>
          </SectionCard>
        </div>
      ) : (
        <TableCard
          label={t('versions.published')}
          title={t('versions.published')}
          footer={t('versions.pinnedNote')}
        >
          <table className="w-full min-w-[760px] text-sm">
            <thead>
              <tr className="text-muted-foreground border-b text-left text-xs">
                <th className="px-3 py-2 font-medium">{t('versions.version')}</th>
                <th className="px-3 py-2 font-medium">{t('versions.status')}</th>
                <th className="px-3 py-2 font-medium">{t('versions.inForceFrom')}</th>
                <th className="px-3 py-2 font-medium">{t('versions.publishedBy')}</th>
                <th className="px-3 py-2 font-medium">{t('versions.note')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('versions.pinned')}</th>
              </tr>
            </thead>
            <tbody>
              {published.map((version) => (
                <tr key={version.id} className="border-b align-top last:border-0">
                  <td className="px-3 py-2">
                    <Link
                      href={priceBookVersionHref(version.id)}
                      className="text-primary font-medium hover:underline"
                    >
                      {t('versions.versionN', { number: version.number ?? 0 })}
                    </Link>
                  </td>
                  <td className="px-3 py-2">
                    <VersionStatusBadge status={statuses.get(version.id)} />
                  </td>
                  <td className="px-3 py-2">
                    {version.effectiveFrom && <ClientDate date={version.effectiveFrom} showTime />}
                  </td>
                  <td className="px-3 py-2">
                    {version.publishedByName ?? (
                      <span className="text-muted-foreground">{t('versions.accountRemoved')}</span>
                    )}
                    {version.publishedAt && (
                      <span className="text-muted-foreground block text-xs">
                        <ClientDate date={version.publishedAt} />
                      </span>
                    )}
                  </td>
                  <td className="max-w-[320px] px-3 py-2">{version.note}</td>
                  <td
                    className="px-3 py-2 text-right tabular-nums"
                    data-testid={`pinned-${version.number}`}
                  >
                    {version.pinnedOrgs}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableCard>
      )}
    </div>
  );
}
