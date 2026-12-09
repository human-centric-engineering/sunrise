/**
 * OrgAiBilling — the AI part of an org's billing page, arranged as Sunrise
 * draws it (§144 t-1219, design A).
 *
 * Under a prepaid way: the balance, the packs, automatic top-up and the
 * activity, in that order, leaving out any the app's display settings turn
 * off (`sections`, from the server). Under postpaid: the period's charges in
 * place of a balance. Each piece is its own component, given what it shows,
 * so a fork can place any of them on a page of its own instead.
 *
 * Makes no request: the page loads what it is given.
 */

import { useTranslations } from 'next-intl';

import { PrepaidActivitySection } from '@/components/admin/billing/prepaid/activity-section';
import { PrepaidBalanceCard, measureOf } from '@/components/admin/billing/prepaid/balance-card';
import { PrepaidPacksSection } from '@/components/admin/billing/prepaid/packs-section';
import { PostpaidUseSection } from '@/components/admin/billing/prepaid/postpaid-section';
import { PrepaidTopUpSection } from '@/components/admin/billing/prepaid/top-up-section';
import type {
  OrgBalanceJson,
  PeriodChargesJson,
  TopUpJson,
} from '@/components/admin/billing/prepaid/types';

/** What the page loaded: a prepaid balance with its top-up, or a postpaid period. */
export type OrgAiBillingData =
  | {
      way: 'prepaid';
      /** `null`: the balance could not be loaded. */
      balance: OrgBalanceJson | null;
      /** `null`: top-up could not be loaded. */
      topUp: TopUpJson | null;
    }
  | { way: 'postpaid'; charges: PeriodChargesJson | null };

export interface OrgAiBillingProps {
  orgId: string;
  orgName: string;
  data: OrgAiBillingData;
  /** Plan labels by key, for the activity's allowance rows. */
  planLabels?: Record<string, string>;
  /** Paging links for the activity. */
  olderHref?: string | null;
  newestHref?: string | null;
}

export function OrgAiBilling({
  orgId,
  orgName,
  data,
  planLabels,
  olderHref,
  newestHref,
}: OrgAiBillingProps) {
  const t = useTranslations('admin.billing.prepaid');

  if (data.way === 'postpaid') {
    return data.charges ? (
      <PostpaidUseSection charges={data.charges} />
    ) : (
      <p role="alert" className="text-destructive text-sm">
        {t('postpaid.loadFailed')}
      </p>
    );
  }

  const { balance, topUp } = data;
  if (!balance) {
    return (
      <p role="alert" className="text-destructive text-sm">
        {t('balance.loadFailed')}
      </p>
    );
  }
  const shows = new Set(balance.sections);
  const measure = measureOf(balance);
  const buyHref = shows.has('packs') ? '#buy' : undefined;
  const packLabels = Object.fromEntries((balance.packs ?? []).map((p) => [p.key, p.label]));

  return (
    <div className="space-y-6">
      {shows.has('balance') && (
        <PrepaidBalanceCard
          balance={balance}
          topUp={topUp}
          showTopUpSummary={shows.has('topUp')}
          topUpHref={shows.has('topUp') ? '#top-up' : undefined}
          buyHref={buyHref}
        />
      )}
      {shows.has('packs') && (
        <PrepaidPacksSection
          orgId={orgId}
          packs={balance.packs}
          measure={measure}
          mayBuy={balance.mayChange}
        />
      )}
      {shows.has('topUp') && (
        <PrepaidTopUpSection
          orgId={orgId}
          orgName={orgName}
          topUp={topUp}
          measure={measure}
          buyHref={buyHref}
        />
      )}
      {shows.has('activity') && (
        <PrepaidActivitySection
          entries={balance.entries}
          measure={measure}
          planLabels={planLabels}
          packLabels={packLabels}
          olderHref={olderHref}
          newestHref={newestHref}
        />
      )}
    </div>
  );
}
