/**
 * OrgWaitingCharges — an org's AI charges that failed and wait to be charged
 * or written off, for platform staff (§144 t-1233,
 * `.context/billing/prepaid-balances.md#where-a-debit-happens`).
 *
 * One line per waiting charge: when the call was made, what it was (the
 * app's activity, else the operation), how long its charge has been failing
 * and the last error's code. The sweep keeps retrying each until it goes
 * through; staff may write one off, or every one listed, with a reason,
 * which records a zero entry (`written_off`) and ends the retries. Or staff
 * try one, or every one listed, now (t-1237), whatever the org's status, and
 * are told what happened to each. One whose cost row is gone can only be
 * written off, and its line says so. For an exempt or suspended org, which
 * the sweep does not visit, the box says Sunrise will not try them by itself.
 *
 * Reads only what the staff balance read already carries (`waitingCharges`),
 * so it adds no request to the page. Renders nothing while none waits.
 */

import { useFormatter, useNow, useTranslations } from 'next-intl';

import type { BalanceMeasure, StaffBalanceJson } from '@/components/admin/billing/prepaid/types';
import {
  RetryChargesDialog,
  WriteOffChargesDialog,
} from '@/components/admin/orgs/org-balance-forms';

export interface OrgWaitingChargesProps {
  orgId: string;
  charges: StaffBalanceJson['waitingCharges'];
  /** How many wait in all; more than `charges` when the read listed only the first 100. */
  total: number;
  /** Whether this viewer may try or write them off (from the install org). */
  mayChange: boolean;
  /** What a charge's amount is counted in. */
  measure: BalanceMeasure;
  /** Why the sweep does not retry them by itself (the org is exempt or suspended), if so. */
  notRetried: StaffBalanceJson['waitingNotRetried'];
}

export function OrgWaitingCharges({
  orgId,
  charges,
  total,
  mayChange,
  measure,
  notRetried,
}: OrgWaitingChargesProps) {
  const t = useTranslations('englishOnly.staff.orgAi.balance.waiting');
  const format = useFormatter();
  // Given, so the time ago is measured from this render (review round 1).
  const now = useNow();
  if (charges.length === 0) return null;
  const whatOf = (charge: (typeof charges)[number]) => charge.activityKey ?? charge.operation;
  const retryable = charges
    .filter((charge) => !charge.costRowMissing)
    .map((charge) => ({ costLogId: charge.costLogId, what: whatOf(charge) }));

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
          <div className="flex flex-wrap gap-2">
            {retryable.length > 1 && (
              <RetryChargesDialog
                key={`retry-all:${retryable.map((charge) => charge.costLogId).join(',')}`}
                orgId={orgId}
                charges={retryable}
                all
                measure={measure}
              />
            )}
            <WriteOffChargesDialog
              key={`all:${charges.map((charge) => charge.costLogId).join(',')}`}
              orgId={orgId}
              costLogIds={charges.map((charge) => charge.costLogId)}
              all
            />
          </div>
        )}
      </div>
      <p className="text-muted-foreground text-sm">{t('explain')}</p>
      {notRetried !== null && (
        <p className="text-sm font-medium" data-testid="org-waiting-not-retried">
          {t(`notRetried.${notRetried}`)}
        </p>
      )}
      {total > charges.length && (
        <p className="text-sm">{t('more', { shown: charges.length, total })}</p>
      )}
      <ul className="space-y-3">
        {charges.map((charge) => (
          <li
            key={charge.costLogId}
            className="flex min-w-0 flex-col gap-2 text-sm sm:flex-row sm:items-start sm:justify-between"
            data-testid="org-waiting-charge"
          >
            {/* At phone width the sentence takes the line and its buttons go
                below it; beside them it would be squeezed into a narrow column
                and broken mid-word. */}
            <div className="min-w-0 space-y-1 sm:flex-1">
              <p className="min-w-0 break-words">
                {t('line', {
                  what: whatOf(charge),
                  when: format.dateTime(new Date(charge.occurredAt), 'dateTime'),
                  since: format.relativeTime(new Date(charge.firstFailedAt), now),
                  error: charge.lastError,
                })}
              </p>
              {charge.costRowMissing && (
                <p className="text-muted-foreground min-w-0 break-words">{t('costRowMissing')}</p>
              )}
            </div>
            {mayChange && (
              <div className="flex shrink-0 flex-wrap gap-2">
                {!charge.costRowMissing && (
                  <RetryChargesDialog
                    key={`retry:${charge.costLogId}`}
                    orgId={orgId}
                    charges={[{ costLogId: charge.costLogId, what: whatOf(charge) }]}
                    all={false}
                    measure={measure}
                  />
                )}
                <WriteOffChargesDialog
                  key={charge.costLogId}
                  orgId={orgId}
                  costLogIds={[charge.costLogId]}
                  all={false}
                />
              </div>
            )}
          </li>
        ))}
      </ul>
      {!mayChange && <p className="text-muted-foreground text-sm">{t('readOnly')}</p>}
    </section>
  );
}
