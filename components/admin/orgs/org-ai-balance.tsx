/**
 * OrgAiBalance — an org's AI balance, for platform staff (§144 t-1219,
 * design B2).
 *
 * The balance, what it is worth, the billing currency and the level below
 * which new work is refused; one line on automatic top-up; the three staff
 * acts (grant, adjust, record an offline purchase); where the balance came
 * from (one row per addition, a refunded or disputed purchase tagged); and
 * every movement, with what it cost the platform and the markup, filtered by
 * kind, paged, and downloadable as CSV. Refunds and disputes have no screen
 * of their own: they are rows here. A pack's refund that failed at the
 * provider after the balance was reduced for it is a line above the lots,
 * with staff's two ways to resolve it (t-1232). AI charges that failed and
 * wait to be charged are a list above that, under every way to charge, each
 * with staff's write-off (t-1233) and a try-now (t-1237).
 *
 * Under postpaid there is no balance: the card reads "AI use this period",
 * and there are no acts and no lots. Every movement is the same.
 *
 * The vendor's own tooling, built as drawn with no display settings. Given
 * what it shows; its only requests are the forms' saves.
 */

import { useFormatter, useLocale, useTranslations } from 'next-intl';

import {
  balanceAmount,
  moneyAmount,
  signedBalanceAmount,
} from '@/components/admin/billing/prepaid/format';
import type {
  PeriodChargesJson,
  StaffBalanceJson,
  TopUpJson,
} from '@/components/admin/billing/prepaid/types';
import {
  AdjustBalanceDialog,
  GrantCreditsDialog,
  OfflinePurchaseDialog,
} from '@/components/admin/orgs/org-balance-forms';
import { OrgRefundFailures } from '@/components/admin/orgs/org-refund-failures';
import { OrgWaitingCharges } from '@/components/admin/orgs/org-waiting-charges';
import { Badge } from '@/components/ui/badge';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toBigInt } from '@/lib/billing/balance/amounts';
import { ENTRY_GROUP_KEYS, type EntryGroup } from '@/lib/billing/balance/entry-groups';

export interface OrgAiBalanceLinks {
  /** The page filtered to each group, and unfiltered (`all`). */
  groups: Record<EntryGroup | 'all', string>;
  older: string | null;
  newest: string | null;
  csv: string;
}

export interface OrgAiBalanceProps {
  orgId: string;
  balance: StaffBalanceJson;
  /** Automatic top-up (prepaid); `null` when it could not be loaded or does not apply. */
  topUp: TopUpJson | null;
  /** This period's charges (postpaid); `null` otherwise. */
  charges: PeriodChargesJson | null;
  /** The group the movements are filtered to, if any. */
  group: EntryGroup | null;
  links: OrgAiBalanceLinks;
}

function percent(bps: number): string {
  return `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
}

export function OrgAiBalance({ orgId, balance, topUp, charges, group, links }: OrgAiBalanceProps) {
  const t = useTranslations('englishOnly.staff.orgAi.balance');
  const locale = useLocale();
  const format = useFormatter();
  const measure = { unit: balance.unit, currency: balance.currency };
  const amount = (micros: string) => balanceAmount(locale, micros, measure);
  const date = (iso: string) => format.dateTime(new Date(iso), 'short');
  // Period bounds and expiries are UTC midnights or ends of UTC days: read in UTC (review round 3).
  const utcDate = (iso: string) =>
    format.dateTime(new Date(iso), {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });
  const prepaid = balance.way !== 'postpaid';
  const balanceMicros = balance.spendableMicros;
  const pack = topUp?.packs.find((p) => p.key === topUp.settings.packKey) ?? null;

  const lotKind = (lot: StaffBalanceJson['lots'][number]): string => {
    switch (lot.kind) {
      case 'PURCHASE':
        return (
          t('lot.purchase', { pack: lot.payment?.packKey ?? '—' }) +
          (lot.payment?.topUp ? ` ${t('lot.topUp')}` : '')
        );
      case 'ALLOWANCE':
        return t('lot.allowance', { plan: lot.planKey ?? '—' });
      case 'GRANT':
        return t('lot.grant', { reason: lot.reason ?? '—' });
      case 'OFFLINE_PURCHASE':
        return t('lot.offline', { reference: lot.reference ?? '—' });
      case 'ADJUSTMENT':
        return t('lot.adjustment', { reason: lot.reason ?? '—' });
    }
  };

  const paid = (lot: StaffBalanceJson['lots'][number]): string => {
    if (lot.payment?.amountMinor && lot.currency) {
      return t('lot.paidWithTax', {
        price: moneyAmount(locale, lot.payment.amountMinor, lot.currency),
        tax: moneyAmount(locale, lot.payment.taxMinor ?? '0', lot.currency),
      });
    }
    if (lot.kind === 'OFFLINE_PURCHASE' && lot.currency) {
      return moneyAmount(locale, lot.moneyValueMinor, lot.currency);
    }
    return t('lot.none');
  };

  return (
    <div className="space-y-6" data-testid="org-ai-balance">
      <div className="flex flex-wrap items-start justify-between gap-4">
        {prepaid ? (
          <div className="space-y-1">
            <p className="text-3xl font-semibold tabular-nums" data-testid="staff-balance-amount">
              {amount(balanceMicros)}
            </p>
            {balance.worth && (
              <p className="text-muted-foreground text-sm">
                {t('worth', {
                  amount: moneyAmount(locale, balance.worth.amountMinor, balance.worth.currency),
                })}
              </p>
            )}
            <p className="text-sm">
              {t('currency', { currency: balance.currency?.toUpperCase() ?? t('noCurrency') })} ·{' '}
              {t('reserve', { reserve: amount(balance.reserveMicros) })}
            </p>
          </div>
        ) : (
          <div className="space-y-1" data-testid="staff-postpaid">
            <p className="font-medium">{t('postpaidHeading')}</p>
            {charges ? (
              <>
                <p className="text-3xl font-semibold tabular-nums">
                  {moneyAmount(locale, charges.chargedMinor, charges.currency)}
                </p>
                <p className="text-muted-foreground text-sm">
                  {charges.period.fromSubscription
                    ? t('postpaidInvoice', { date: utcDate(charges.period.to) })
                    : t('postpaidNoSubscription')}
                </p>
              </>
            ) : (
              <p role="alert" className="text-destructive text-sm">
                {t('postpaidLoadFailed')}
              </p>
            )}
          </div>
        )}
        {prepaid && balance.mayChange && (
          <div className="flex flex-wrap gap-2">
            <GrantCreditsDialog
              orgId={orgId}
              measure={measure}
              orgSeesReason={balance.orgSeesGrantReason}
            />
            <AdjustBalanceDialog orgId={orgId} measure={measure} balanceMicros={balanceMicros} />
            {balance.currency && (
              <OfflinePurchaseDialog orgId={orgId} measure={measure} currency={balance.currency} />
            )}
          </div>
        )}
      </div>
      {prepaid && !balance.mayChange && (
        <p className="text-muted-foreground text-sm">{t('readOnly')}</p>
      )}

      {prepaid && (
        <p className="text-sm" data-testid="staff-top-up-line">
          {topUp === null
            ? t('topUp.failed')
            : topUp.state === 'off'
              ? t('topUp.off')
              : t('topUp.on', {
                  state: t(`topUp.state.${topUp.state}`),
                  threshold: topUp.settings.thresholdMicros
                    ? amount(topUp.settings.thresholdMicros)
                    : '—',
                  pack: pack?.label ?? topUp.settings.packKey ?? '—',
                  maximum: topUp.settings.monthlyMaximumMinor
                    ? moneyAmount(locale, topUp.settings.monthlyMaximumMinor, topUp.currency)
                    : '—',
                })}
          {topUp?.consent &&
            ` ${t('topUp.agreed', { name: topUp.agreedBy ?? t('topUp.someone'), date: date(topUp.consent.agreedAt) })}`}
        </p>
      )}

      <OrgWaitingCharges
        orgId={orgId}
        charges={balance.waitingCharges}
        total={balance.waitingChargesTotal}
        mayChange={balance.mayChange}
        way={balance.way}
        measure={measure}
        notRetried={balance.waitingNotRetried}
      />

      {prepaid && (
        <OrgRefundFailures
          orgId={orgId}
          lots={balance.lots}
          measure={measure}
          balanceMicros={balanceMicros}
          mayChange={balance.mayChange}
        />
      )}

      {prepaid && (
        <section className="space-y-2">
          <h3 className="font-medium">{t('lots.heading')}</h3>
          {balance.lots.length === 0 ? (
            <p className="text-muted-foreground text-sm">{t('lots.none')}</p>
          ) : (
            <div className="overflow-x-auto rounded-md border">
              <Table className="min-w-[720px]">
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('lots.added')}</TableHead>
                    <TableHead>{t('lots.kind')}</TableHead>
                    <TableHead className="text-right">{t('lots.amount')}</TableHead>
                    <TableHead className="text-right">{t('lots.left')}</TableHead>
                    <TableHead>{t('lots.paid')}</TableHead>
                    <TableHead>{t('lots.expires')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {balance.lots.map((lot) => {
                    const refunded =
                      lot.payment &&
                      (lot.payment.status === 'REFUNDED' ||
                        toBigInt(lot.payment.refundedMinor) > 0n);
                    const disputed = lot.payment && lot.payment.dispute !== 'NONE';
                    return (
                      <TableRow key={lot.id}>
                        <TableCell className="whitespace-nowrap">{date(lot.createdAt)}</TableCell>
                        <TableCell>
                          {lotKind(lot)}
                          {refunded && (
                            <Badge variant="secondary" className="ml-2">
                              {t('lots.refunded', {
                                date: date(lot.payment?.updatedAt ?? lot.createdAt),
                              })}
                            </Badge>
                          )}
                          {disputed && (
                            <Badge variant="destructive" className="ml-2">
                              {t(
                                `lots.dispute.${lot.payment?.dispute === 'WON' || lot.payment?.dispute === 'LOST' ? lot.payment.dispute : 'OPEN'}`,
                                {
                                  date: date(
                                    lot.payment?.disputeAppliedAt ??
                                      lot.payment?.updatedAt ??
                                      lot.createdAt
                                  ),
                                }
                              )}
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {amount(lot.amountMicros)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {amount(lot.remainingMicros)}
                        </TableCell>
                        <TableCell>{paid(lot)}</TableCell>
                        <TableCell>
                          {lot.expiresAt ? utcDate(lot.expiresAt) : t('lots.never')}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
        </section>
      )}

      <section className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-medium">{t('movements.heading')}</h3>
          <a href={links.csv} className="text-sm underline">
            {t('movements.csv')}
          </a>
        </div>
        <nav className="flex flex-wrap gap-2 text-sm" aria-label={t('movements.filter')}>
          {(['all', ...ENTRY_GROUP_KEYS] as const).map((key) => {
            const active = (group ?? 'all') === key;
            return (
              <a
                key={key}
                href={links.groups[key]}
                aria-current={active ? 'true' : undefined}
                className={`rounded-full border px-3 py-1 ${active ? 'bg-muted font-medium' : ''}`}
              >
                {t(`movements.group.${key}`)}
              </a>
            );
          })}
        </nav>
        <p className="text-muted-foreground text-xs">{t('movements.staffOnly')}</p>
        {balance.entries.length === 0 ? (
          <p className="text-muted-foreground text-sm">{t('movements.none')}</p>
        ) : (
          <div className="overflow-x-auto rounded-md border">
            <Table className="min-w-[860px]">
              <TableHeader>
                <TableRow>
                  <TableHead>{t('movements.when')}</TableHead>
                  <TableHead>{t('movements.kind')}</TableHead>
                  <TableHead>{t('movements.detail')}</TableHead>
                  <TableHead className="text-right">{t('movements.cost')}</TableHead>
                  <TableHead className="text-right">{t('movements.markup')}</TableHead>
                  <TableHead className="text-right">{t('movements.change')}</TableHead>
                  {prepaid && <TableHead className="text-right">{t('movements.after')}</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {balance.entries.map((entry) => {
                  const added = toBigInt(entry.amountMicros) > 0n;
                  return (
                    <TableRow key={entry.id}>
                      <TableCell className="whitespace-nowrap">
                        {format.dateTime(new Date(entry.occurredAt), 'dateTime')}
                      </TableCell>
                      <TableCell>{t(`movements.kinds.${entry.kind}`)}</TableCell>
                      <TableCell className="max-w-xs">
                        {[entry.activityKey ?? entry.operation, entry.reason, entry.notCharged]
                          .filter(Boolean)
                          .join(' · ') || '—'}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {entry.costUsd ? `$${entry.costUsd}` : '—'}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {entry.markupBps === null
                          ? '—'
                          : entry.ownKey
                            ? t('movements.fee', { rate: percent(entry.markupBps) })
                            : percent(entry.markupBps)}
                      </TableCell>
                      <TableCell
                        className={`text-right tabular-nums ${added ? 'text-green-700 dark:text-green-400' : ''}`}
                      >
                        {signedBalanceAmount(locale, entry.amountMicros, measure)}
                      </TableCell>
                      {prepaid && (
                        <TableCell className="text-right tabular-nums">
                          {amount(entry.balanceAfterMicros)}
                        </TableCell>
                      )}
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
        <div className="flex flex-wrap gap-4 text-sm">
          {links.newest && (
            <a href={links.newest} className="underline">
              {t('movements.newest')}
            </a>
          )}
          {links.older && (
            <a href={links.older} className="underline">
              {t('movements.older')}
            </a>
          )}
        </div>
      </section>
    </div>
  );
}
