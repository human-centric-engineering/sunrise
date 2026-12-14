/**
 * PrepaidActivitySection — an org's recent balance activity (§144 t-1219,
 * design A1 §4).
 *
 * A table, newest first: when, what happened in plain words, the change
 * (an addition in green with a plus sign) and the balance after. A grant
 * reads "Added by our team: [reason]" when the server sends the reason (a
 * fork can turn that off, and then it is not sent). Never cost or markup.
 *
 * Given the entries; it makes no request. Paging is a link the page gives
 * (`olderHref`), so the page decides how older entries are loaded.
 */

import { useFormatter, useLocale, useTranslations } from 'next-intl';

import {
  moneyAmount,
  signedBalanceAmount,
  balanceAmount,
} from '@/components/admin/billing/prepaid/format';
import type { BalanceMeasure, OrgBalanceJson } from '@/components/admin/billing/prepaid/types';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toBigInt } from '@/lib/billing/balance/amounts';

type Entry = OrgBalanceJson['entries'][number];

export interface PrepaidActivitySectionProps {
  entries: Entry[];
  measure: BalanceMeasure;
  /** Plan labels by key, for "Included with your Team plan". */
  planLabels?: Record<string, string>;
  /** Pack labels by key, for "Automatic top-up: Starter pack". */
  packLabels?: Record<string, string>;
  /** Where the next, older page is; `null` when there is none. */
  olderHref?: string | null;
  /** Where the newest page is, when this is an older one. */
  newestHref?: string | null;
  id?: string;
}

export function PrepaidActivitySection({
  entries,
  measure,
  planLabels = {},
  packLabels = {},
  olderHref = null,
  newestHref = null,
  id = 'activity',
}: PrepaidActivitySectionProps) {
  const t = useTranslations('admin.billing.prepaid.activity');
  const locale = useLocale();
  const format = useFormatter();
  const month = (iso: string) =>
    format.dateTime(new Date(iso), { month: 'long', year: 'numeric', timeZone: 'UTC' });

  const describe = (entry: Entry): { text: string; note: string | null } => {
    const source = entry.source;
    const pack = source?.packKey ? (packLabels[source.packKey] ?? source.packKey) : '';
    const plan = source?.planKey ? (planLabels[source.planKey] ?? source.planKey) : '';
    switch (entry.kind) {
      case 'USAGE':
        return { text: t('usage', { label: entry.label }), note: null };
      case 'ACTIVITY':
        return { text: entry.reason ?? entry.label, note: null };
      case 'ACTIVITY_REVERSED':
        return { text: t('activityReversed', { label: entry.reason ?? entry.label }), note: null };
      case 'PURCHASE': {
        const paid =
          source?.paidMinor && source.currency
            ? moneyAmount(
                locale,
                (toBigInt(source.paidMinor) + toBigInt(source.taxMinor ?? '0')).toString(),
                source.currency
              )
            : null;
        return {
          text: source?.topUp ? t('topUp', { pack }) : t('purchase', { pack }),
          note: paid ? t('paidWithTax', { amount: paid }) : null,
        };
      }
      case 'OFFLINE_PURCHASE':
        return { text: t('offlinePurchase'), note: null };
      case 'ALLOWANCE':
        return {
          text: source?.periodStart
            ? t('allowance', { plan, month: month(source.periodStart) })
            : t('allowanceNoPeriod', { plan }),
          note: null,
        };
      case 'GRANT':
        return {
          text: entry.reason ? t('grant', { reason: entry.reason }) : t('grantNoReason'),
          note: null,
        };
      case 'ADJUSTMENT':
        return { text: t('adjustment'), note: null };
      case 'EXPIRY':
        return {
          text:
            source?.lotKind === 'ALLOWANCE' && source.periodStart
              ? t('expiredAllowance', { month: month(source.periodStart) })
              : t(`expired.${source?.lotKind ?? 'unknown'}`),
          note: null,
        };
      case 'REFUND':
        return { text: t('refund', { pack: pack || t('aPack') }), note: null };
      case 'DISPUTE':
        return { text: t('dispute'), note: null };
      case 'SHORTFALL_SETTLED':
        return { text: t('shortfallSettled'), note: null };
    }
  };

  return (
    <section id={id} className="space-y-3" data-testid="prepaid-activity">
      <div>
        <h2 className="text-lg font-semibold">{t('heading')}</h2>
        <p className="text-muted-foreground text-sm">{t('intro')}</p>
      </div>
      {entries.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t('none')}</p>
      ) : (
        <div className="overflow-x-auto rounded-md border">
          <Table className="min-w-[620px]">
            <TableHeader>
              <TableRow>
                <TableHead>{t('date')}</TableHead>
                <TableHead>{t('what')}</TableHead>
                <TableHead className="text-right">{t('change')}</TableHead>
                <TableHead className="text-right">{t('after')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {entries.map((entry) => {
                const { text, note } = describe(entry);
                const added = toBigInt(entry.amountMicros) > 0n;
                return (
                  <TableRow key={entry.id}>
                    <TableCell className="whitespace-nowrap">
                      {format.dateTime(new Date(entry.occurredAt), 'dateTime')}
                    </TableCell>
                    <TableCell>
                      {text}
                      {note && <span className="text-muted-foreground"> ({note})</span>}
                    </TableCell>
                    <TableCell
                      className={`text-right tabular-nums ${added ? 'text-green-700 dark:text-green-400' : ''}`}
                    >
                      {signedBalanceAmount(locale, entry.amountMicros, measure)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {balanceAmount(locale, entry.balanceAfterMicros, measure)}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
      <div className="flex flex-wrap gap-4 text-sm">
        {newestHref && (
          <a href={newestHref} className="underline">
            {t('newest')}
          </a>
        )}
        {olderHref && (
          <a href={olderHref} className="underline">
            {t('older')}
          </a>
        )}
      </div>
    </section>
  );
}
