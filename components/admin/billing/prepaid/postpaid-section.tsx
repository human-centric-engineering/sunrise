/**
 * PostpaidUseSection — an org's AI use this period, under postpaid (§144
 * t-1219, design A4).
 *
 * In place of a balance: what has been charged so far this period in the
 * org's currency, the dates covered, "before tax", and when it is added to
 * the invoice; then the recent charges with the period's total so far after
 * each. No packs and no top-up. Never cost or markup.
 *
 * Given the charges; it makes no request.
 */

import { useFormatter, useLocale, useTranslations } from 'next-intl';

import { moneyAmount } from '@/components/admin/billing/prepaid/format';
import type { PeriodChargesJson } from '@/components/admin/billing/prepaid/types';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatMoneyMicros } from '@/lib/billing/balance/amounts';

export interface PostpaidUseSectionProps {
  charges: PeriodChargesJson;
}

export function PostpaidUseSection({ charges }: PostpaidUseSectionProps) {
  const t = useTranslations('admin.billing.prepaid.postpaid');
  const locale = useLocale();
  const format = useFormatter();
  // The period's bounds are UTC midnights: read them in UTC, or a viewer west
  // of it sees the day before (review round 2).
  const day = (iso: string) =>
    format.dateTime(new Date(iso), {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });
  const money = (micros: string) => formatMoneyMicros(locale, micros, charges.currency);
  // The period's end is exclusive; the last day covered is the one before it.
  const lastDay = new Date(new Date(charges.period.to).getTime() - 1).toISOString();

  return (
    <div className="space-y-6">
      <Card data-testid="postpaid-use">
        <CardHeader>
          <CardTitle>{t('heading')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-1.5 text-sm">
          <p
            className="text-4xl leading-tight font-semibold tabular-nums"
            data-testid="postpaid-amount"
          >
            {moneyAmount(locale, charges.chargedMinor, charges.currency)}
          </p>
          <p className="text-muted-foreground">
            {t('covers', { from: day(charges.period.from), to: day(lastDay) })}
          </p>
          <p>
            {charges.period.fromSubscription
              ? t('invoiced', { date: day(charges.period.to) })
              : t('noSubscription')}
          </p>
          <p className="text-muted-foreground">{t('noBalance')}</p>
        </CardContent>
      </Card>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold">{t('recent')}</h2>
        {charges.charges.length === 0 ? (
          <p className="text-muted-foreground text-sm">{t('none')}</p>
        ) : (
          <div className="overflow-x-auto rounded-md border">
            <Table className="min-w-[560px]">
              <TableHeader>
                <TableRow>
                  <TableHead>{t('date')}</TableHead>
                  <TableHead>{t('what')}</TableHead>
                  <TableHead className="text-right">{t('charge')}</TableHead>
                  <TableHead className="text-right">{t('soFar')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {charges.charges.map((charge) => (
                  <TableRow key={charge.id}>
                    <TableCell className="whitespace-nowrap">
                      {format.dateTime(new Date(charge.occurredAt), 'dateTime')}
                    </TableCell>
                    <TableCell>{t('usage', { label: charge.label })}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {money(charge.chargeMicros)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {money(charge.periodSoFarMicros)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </section>
    </div>
  );
}
