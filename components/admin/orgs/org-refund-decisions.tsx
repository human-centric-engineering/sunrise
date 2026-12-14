/**
 * OrgRefundDecisions — the refunds and lost disputes waiting on platform
 * staff (§144 t-1239, `.context/billing/prepaid-balances.md#refunds-and-disputes`).
 *
 * Sunrise hears a refund's amount and never why, so by default a refund
 * changes no credits and waits here. One line per undecided record, saying
 * what was refunded of which pack and when, and how many of its credits are
 * unused, with three acts: remove the unused credits, remove another amount,
 * leave the balance alone. A lost dispute the app's rule left for a person
 * shows the same way. Below them, each refund that failed at the provider
 * after credits were removed for it, with the amount removed: give them back,
 * or leave the balance alone.
 *
 * Reads only what the staff balance read already carries (`refundRecords`),
 * so it adds no request to the page. Renders nothing while nothing waits.
 */

import { useFormatter, useLocale, useTranslations } from 'next-intl';

import { balanceAmount, moneyAmount } from '@/components/admin/billing/prepaid/format';
import type { BalanceMeasure, StaffBalanceJson } from '@/components/admin/billing/prepaid/types';
import { RefundDecisionDialog } from '@/components/admin/orgs/org-balance-forms';
import { formatUnitCount } from '@/lib/billing/balance/amounts';

type RefundRecord = StaffBalanceJson['refundRecords'][number];

export interface OrgRefundDecisionsProps {
  orgId: string;
  records: StaffBalanceJson['refundRecords'];
  measure: BalanceMeasure;
  /** The balance now, in micros, as the give-back form shows it. */
  balanceMicros: string;
  /** Whether this viewer may decide them (from the install org). */
  mayChange: boolean;
}

/** Whether a micros string is above zero. */
function positive(micros: string | null | undefined): micros is string {
  return micros !== null && micros !== undefined && BigInt(micros) > 0n;
}

export function OrgRefundDecisions({
  orgId,
  records,
  measure,
  balanceMicros,
  mayChange,
}: OrgRefundDecisionsProps) {
  const t = useTranslations('englishOnly.staff.orgAi.balance.refunds');
  const locale = useLocale();
  const format = useFormatter();
  if (records.length === 0) return null;
  const undecided = records.filter((record) => record.failedAt === null);
  const failed = records.filter((record) => record.failedAt !== null);
  const packOf = (record: RefundRecord) =>
    record.payment.packKey + (record.payment.topUp ? ` (${t('topUp')})` : '');
  const money = (minor: string | null, currency: string) =>
    minor === null ? '—' : moneyAmount(locale, minor, currency);
  const date = (at: string) => format.dateTime(new Date(at), 'short');

  return (
    <section
      className="min-w-0 space-y-3 rounded-md border border-amber-500/60 bg-amber-50 p-4 dark:border-amber-400/50 dark:bg-amber-950/30"
      data-testid="org-refund-decisions"
      aria-labelledby={
        undecided.length > 0 ? 'org-refund-decisions-heading' : 'org-refund-failed-heading'
      }
    >
      {undecided.length > 0 && (
        <>
          <h3 id="org-refund-decisions-heading" className="font-medium">
            {t('heading', { count: undecided.length })}
          </h3>
          <p className="text-muted-foreground text-sm">{t('explain')}</p>
          <ul className="space-y-3">
            {undecided.map((record) => {
              const credits = record.credits;
              const line =
                record.kind === 'DISPUTE'
                  ? t('disputeLine', {
                      money: money(record.amountMinor, record.currency),
                      paid: money(record.payment.amountMinor, record.payment.currency),
                      pack: packOf(record),
                      date: date(record.learnedAt),
                    })
                  : t('refundLine', {
                      money: money(record.amountMinor, record.currency),
                      paid: money(record.payment.amountMinor, record.payment.currency),
                      pack: packOf(record),
                      date: date(record.learnedAt),
                    });
              return (
                <li
                  key={record.id}
                  className="flex min-w-0 flex-col gap-2 text-sm sm:flex-row sm:items-start sm:justify-between"
                  data-testid="org-refund-record"
                >
                  {/* At phone width the sentence takes the line and its buttons go below it. */}
                  <div className="min-w-0 space-y-1 sm:flex-1">
                    <p className="min-w-0 break-words">
                      {line}
                      {credits &&
                        ` ${t('unused', {
                          unused: formatUnitCount(locale, credits.unusedMicros),
                          total: balanceAmount(locale, credits.packMicros, measure),
                        })}`}
                    </p>
                    {credits && (
                      <p className="text-muted-foreground min-w-0 break-words">
                        {positive(credits.removableMicros)
                          ? t('removable', {
                              amount: balanceAmount(locale, credits.removableMicros, measure),
                            })
                          : t('nothingRemovable')}
                      </p>
                    )}
                    {(record.reason !== null || record.note !== null) && (
                      <p className="text-muted-foreground min-w-0 break-words">
                        {record.reason !== null && t('providerSaid', { reason: record.reason })}
                        {record.reason !== null && record.note !== null && ' '}
                        {record.note !== null && t('providerNote', { note: record.note })}
                      </p>
                    )}
                  </div>
                  {mayChange && (
                    <div className="flex shrink-0 flex-wrap gap-2">
                      {credits &&
                        positive(credits.unusedMicros) &&
                        positive(credits.removableMicros) && (
                          <RefundDecisionDialog
                            key={`unused:${record.id}:${credits.unusedMicros}`}
                            orgId={orgId}
                            recordId={record.id}
                            mode="unused"
                            measure={measure}
                            amountMicros={
                              BigInt(credits.unusedMicros) < BigInt(credits.removableMicros)
                                ? credits.unusedMicros
                                : credits.removableMicros
                            }
                            balanceMicros={balanceMicros}
                          />
                        )}
                      {credits && positive(credits.removableMicros) && (
                        <RefundDecisionDialog
                          key={`other:${record.id}:${credits.removableMicros}`}
                          orgId={orgId}
                          recordId={record.id}
                          mode="other"
                          measure={measure}
                          amountMicros={credits.removableMicros}
                          balanceMicros={balanceMicros}
                        />
                      )}
                      <RefundDecisionDialog
                        key={`keep:${record.id}`}
                        orgId={orgId}
                        recordId={record.id}
                        mode="keep"
                        measure={measure}
                        amountMicros="0"
                        balanceMicros={balanceMicros}
                      />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
      {failed.length > 0 && (
        <>
          <h3 id="org-refund-failed-heading" className="font-medium">
            {t('failedHeading')}
          </h3>
          <ul className="space-y-3">
            {failed.map((record) => {
              const removed = record.removedMicros ?? '0';
              return (
                <li
                  key={record.id}
                  className="flex min-w-0 flex-col gap-2 text-sm sm:flex-row sm:items-start sm:justify-between"
                  data-testid="org-refund-failed"
                >
                  <p className="min-w-0 break-words sm:flex-1">
                    {t('failedLine', {
                      money: money(record.amountMinor, record.currency),
                      pack: packOf(record),
                      date: date(record.failedAt ?? record.learnedAt),
                      amount: balanceAmount(locale, removed, measure),
                    })}
                  </p>
                  {mayChange && (
                    <div className="flex shrink-0 flex-wrap gap-2">
                      <RefundDecisionDialog
                        key={`give:${record.id}:${removed}`}
                        orgId={orgId}
                        recordId={record.id}
                        mode="give_back"
                        measure={measure}
                        amountMicros={removed}
                        balanceMicros={balanceMicros}
                      />
                      <RefundDecisionDialog
                        key={`keep-failed:${record.id}`}
                        orgId={orgId}
                        recordId={record.id}
                        mode="keep_failed"
                        measure={measure}
                        amountMicros={removed}
                        balanceMicros={balanceMicros}
                      />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
      {records.length >= 100 && <p className="text-sm">{t('more', { shown: records.length })}</p>}
      {!mayChange && <p className="text-muted-foreground text-sm">{t('readOnly')}</p>}
    </section>
  );
}
