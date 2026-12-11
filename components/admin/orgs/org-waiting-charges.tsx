/**
 * OrgWaitingCharges — an org's AI charges that failed and wait to be charged
 * or written off, for platform staff (§144 t-1233,
 * `.context/billing/prepaid-balances.md#where-a-debit-happens`).
 *
 * One line per waiting charge: when the call was made, what it was (the
 * app's activity, else the operation), how long its charge has been failing
 * and the last error's code. The sweep keeps retrying each until it goes
 * through; staff may write one off, or every one listed, with a reason,
 * which records a zero entry (`written_off`) and ends the retries.
 *
 * Reads only what the staff balance read already carries (`waitingCharges`),
 * so it adds no request to the page. Renders nothing while none waits.
 */

import { useFormatter, useNow, useTranslations } from 'next-intl';

import type { StaffBalanceJson } from '@/components/admin/billing/prepaid/types';
import { WriteOffChargesDialog } from '@/components/admin/orgs/org-balance-forms';

export interface OrgWaitingChargesProps {
  orgId: string;
  charges: StaffBalanceJson['waitingCharges'];
  /** How many wait in all; more than `charges` when the read listed only the first 100. */
  total: number;
  /** Whether this viewer may write them off (from the install org). */
  mayChange: boolean;
}

export function OrgWaitingCharges({ orgId, charges, total, mayChange }: OrgWaitingChargesProps) {
  const t = useTranslations('englishOnly.staff.orgAi.balance.waiting');
  const format = useFormatter();
  // Given, so the time ago is measured from this render (review round 1).
  const now = useNow();
  if (charges.length === 0) return null;

  return (
    <section
      className="min-w-0 space-y-3 rounded-md border border-amber-500/60 bg-amber-50 p-4 dark:border-amber-400/50 dark:bg-amber-950/30"
      data-testid="org-waiting-charges"
      aria-labelledby="org-waiting-charges-heading"
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <h3 id="org-waiting-charges-heading" className="font-medium">
          {t('heading', { count: total })}
        </h3>
        {mayChange && charges.length > 1 && (
          <WriteOffChargesDialog
            key={`all:${charges.map((charge) => charge.costLogId).join(',')}`}
            orgId={orgId}
            costLogIds={charges.map((charge) => charge.costLogId)}
            all
          />
        )}
      </div>
      <p className="text-muted-foreground text-sm">{t('explain')}</p>
      {total > charges.length && (
        <p className="text-sm">{t('more', { shown: charges.length, total })}</p>
      )}
      <ul className="space-y-3">
        {charges.map((charge) => (
          <li
            key={charge.costLogId}
            className="flex min-w-0 flex-wrap items-start justify-between gap-2 text-sm"
            data-testid="org-waiting-charge"
          >
            <p className="min-w-0 break-words">
              {t('line', {
                what: charge.activityKey ?? charge.operation,
                when: format.dateTime(new Date(charge.occurredAt), 'dateTime'),
                since: format.relativeTime(new Date(charge.firstFailedAt), now),
                error: charge.lastError,
              })}
            </p>
            {mayChange && (
              <WriteOffChargesDialog
                key={charge.costLogId}
                orgId={orgId}
                costLogIds={[charge.costLogId]}
                all={false}
              />
            )}
          </li>
        ))}
      </ul>
      {!mayChange && <p className="text-muted-foreground text-sm">{t('readOnly')}</p>}
    </section>
  );
}
