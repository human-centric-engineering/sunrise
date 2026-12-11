/**
 * OrgRefundFailures — a pack's refunds that failed at the payment provider
 * after the org's balance was reduced for them, for platform staff (§144
 * t-1232, `.context/billing/prepaid-balances.md#refunds-and-disputes`).
 *
 * One line per marked payment: the pack, the amount the provider reports
 * failed and when it was recorded, and what the balance was reduced by.
 * Nothing is given back by itself: staff give the credits back (the
 * adjustment form, filled with the amount and a reason naming the payment)
 * or mark it settled another way, with a reason. Either clears the mark.
 *
 * Reads only what the balance view already carries (each lot's payment), so
 * it adds no request to the page. Renders nothing while no payment is marked.
 */

import { useFormatter, useLocale, useTranslations } from 'next-intl';

import { balanceAmount, moneyAmount } from '@/components/admin/billing/prepaid/format';
import type { BalanceMeasure, StaffBalanceJson } from '@/components/admin/billing/prepaid/types';
import {
  AdjustBalanceDialog,
  SettleRefundFailureDialog,
} from '@/components/admin/orgs/org-balance-forms';

export interface OrgRefundFailuresProps {
  orgId: string;
  lots: StaffBalanceJson['lots'];
  measure: BalanceMeasure;
  /** The balance now, in micros, as the adjustment form shows it. */
  balanceMicros: string;
  /** Whether this viewer may change the org's balance (from the install org). */
  mayChange: boolean;
}

export function OrgRefundFailures({
  orgId,
  lots,
  measure,
  balanceMicros,
  mayChange,
}: OrgRefundFailuresProps) {
  const t = useTranslations('englishOnly.staff.orgAi.balance.refundFailed');
  const locale = useLocale();
  const format = useFormatter();
  const marked = lots.flatMap((lot) => {
    const payment = lot.payment;
    if (!payment || payment.refundFailedMicros === null || payment.refundFailedAt === null) {
      return [];
    }
    return [
      { lotId: lot.id, payment, micros: payment.refundFailedMicros, at: payment.refundFailedAt },
    ];
  });
  if (marked.length === 0) return null;

  return (
    <section
      className="min-w-0 space-y-3 rounded-md border border-amber-500/60 bg-amber-50 p-4 dark:border-amber-400/50 dark:bg-amber-950/30"
      data-testid="org-refund-failures"
      aria-labelledby="org-refund-failures-heading"
    >
      <h3 id="org-refund-failures-heading" className="font-medium">
        {t('heading')}
      </h3>
      <ul className="space-y-3">
        {marked.map(({ lotId, payment, micros, at }) => {
          const pack = payment.packKey + (payment.topUp ? ` (${t('topUp')})` : '');
          const date = format.dateTime(new Date(at), 'short');
          return (
            <li key={lotId} className="space-y-2 text-sm" data-testid="org-refund-failure">
              <p className="break-words">
                {payment.refundFailedMinor !== null
                  ? t('line', {
                      pack,
                      money: moneyAmount(locale, payment.refundFailedMinor, payment.currency),
                      date,
                    })
                  : t('lineNoAmount', { pack, date })}{' '}
                {t('reduced', { amount: balanceAmount(locale, micros, measure) })}
              </p>
              {mayChange ? (
                <>
                  <p className="text-muted-foreground">{t('decide')}</p>
                  <div className="flex flex-wrap gap-2">
                    {/* Keyed on the mark, so a mark that changes after a refresh refills the form (review round 3). */}
                    <AdjustBalanceDialog
                      key={`give:${payment.id}:${micros}`}
                      orgId={orgId}
                      measure={measure}
                      balanceMicros={balanceMicros}
                      refundFailure={{ paymentId: payment.id, amountMicros: micros }}
                    />
                    <SettleRefundFailureDialog
                      key={`settle:${payment.id}:${micros}`}
                      orgId={orgId}
                      paymentId={payment.id}
                      markMicros={micros}
                    />
                  </div>
                </>
              ) : (
                <p className="text-muted-foreground">{t('readOnly')}</p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
