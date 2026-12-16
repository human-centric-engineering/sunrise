/**
 * PrepaidBalanceCard — an org's AI balance (§144 t-1219, design A1 and A3).
 *
 * The balance as the page's largest figure, what it is worth in money (when
 * the server sends `worth`: a fork can turn it off, and then the field is not
 * there), which part expires next, and a summary of automatic top-up beside
 * it. Above the figure, at most one notice: paused (new AI work refused),
 * else low (only while automatic top-up is not on, design "Low balance").
 *
 * Given everything it shows; it makes no request, so a fork can place it on
 * a page of its own (a member's dashboard, say).
 */

import { useFormatter, useLocale, useTranslations } from 'next-intl';

import { balanceAmount, moneyAmount } from '@/components/admin/billing/prepaid/format';
import type {
  BalanceMeasure,
  OrgBalanceJson,
  TopUpJson,
} from '@/components/admin/billing/prepaid/types';
import { toBigInt } from '@/lib/billing/balance/amounts';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

export interface PrepaidBalanceCardProps {
  balance: OrgBalanceJson;
  /**
   * Automatic top-up: decides whether "low" shows (only while it is off) and
   * fills the summary beside the balance. `null` when it could not be read.
   */
  topUp: TopUpJson | null;
  /** Whether to show the top-up summary beside the balance. Default `true`. */
  showTopUpSummary?: boolean;
  /** Where "See the settings" goes. */
  topUpHref?: string;
  /** Where a low balance's "buy" link goes; left out, or for a viewer who may not buy, no link. */
  buyHref?: string;
}

/** The measure a balance is counted in. */
export function measureOf(balance: Pick<OrgBalanceJson, 'unit' | 'currency'>): BalanceMeasure {
  return { unit: balance.unit, currency: balance.currency };
}

/** The lots that lapse soonest: their date and what is left of them on it. */
function nextExpiry(lots: OrgBalanceJson['lots']): { at: string; micros: bigint } | null {
  let at: string | null = null;
  let micros = 0n;
  for (const lot of lots) {
    if (lot.expiresAt === null) continue;
    const day = lot.expiresAt.slice(0, 10);
    if (at === null || day < at.slice(0, 10)) {
      at = lot.expiresAt;
      micros = toBigInt(lot.remainingMicros);
    } else if (day === at.slice(0, 10)) {
      micros += toBigInt(lot.remainingMicros);
    }
  }
  return at === null ? null : { at, micros };
}

/** Whether the "balance is low" notice shows: below the level, and top-up not on. */
export function isLowBalance(balance: OrgBalanceJson, topUp: TopUpJson | null): boolean {
  if (balance.lowBalanceMicros === null || balance.belowReserve) return false;
  if (topUp && topUp.state !== 'off') return false;
  return toBigInt(balance.balanceMicros) < toBigInt(balance.lowBalanceMicros);
}

export function PrepaidBalanceCard({
  balance,
  topUp,
  showTopUpSummary = true,
  topUpHref,
  buyHref,
}: PrepaidBalanceCardProps) {
  const t = useTranslations('admin.billing.prepaid.balance');
  const locale = useLocale();
  const format = useFormatter();
  const measure = measureOf(balance);
  const amount = (micros: string) => balanceAmount(locale, micros, measure);
  const expiry = nextExpiry(balance.lots);
  const low = isLowBalance(balance, topUp);
  const mayBuy = balance.mayChange && buyHref !== undefined;
  const pack = topUp?.packs.find((p) => p.key === topUp.settings.packKey) ?? null;

  return (
    <Card data-testid="prepaid-balance">
      <CardHeader>
        <CardTitle>{t('heading')}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {balance.belowReserve ? (
          <div
            role="alert"
            className="border-destructive/50 text-destructive rounded-md border px-4 py-3 text-sm"
          >
            <p className="font-medium">
              {t('paused.title', { amount: amount(balance.balanceMicros) })}
            </p>
            <p>{t('paused.body')}</p>
            {mayBuy && (
              <a href={buyHref} className="underline">
                {t('paused.buy')}
              </a>
            )}
          </div>
        ) : low ? (
          <div
            role="status"
            className="rounded-md border border-amber-500/50 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-100"
          >
            <p className="font-medium">
              {t('low.title', { amount: amount(balance.balanceMicros) })}
            </p>
            <p>{t('low.body', { reserve: amount(balance.reserveMicros) })}</p>
            {mayBuy && (
              <a href={buyHref} className="underline">
                {t('low.buy')}
              </a>
            )}
          </div>
        ) : null}

        <div className="flex flex-wrap gap-6">
          <div className="min-w-0 flex-[1_1_320px] space-y-1.5">
            <p
              className="text-4xl leading-tight font-semibold tabular-nums"
              data-testid="prepaid-balance-amount"
            >
              {amount(balance.balanceMicros)}
            </p>
            {balance.worth && (
              <p className="text-muted-foreground text-sm" data-testid="prepaid-balance-worth">
                {t('worth', {
                  amount: moneyAmount(locale, balance.worth.amountMinor, balance.worth.currency),
                })}
              </p>
            )}
            {expiry && (
              <p className="text-sm">
                {t('expiresNext', {
                  amount: amount(expiry.micros.toString()),
                  // An expiry is the end of a UTC day: read it in UTC (review round 3).
                  date: format.dateTime(new Date(expiry.at), {
                    day: 'numeric',
                    month: 'short',
                    year: 'numeric',
                    timeZone: 'UTC',
                  }),
                })}
              </p>
            )}
          </div>

          {topUp && showTopUpSummary && (
            <div className="bg-muted/50 min-w-0 flex-[1_1_280px] space-y-2 rounded-md p-4 text-sm">
              {topUp.state === 'off' ? (
                <>
                  <p className="font-medium">{t('topUp.off')}</p>
                  <p className="text-muted-foreground">
                    {/* Only a viewer who may turn it on is told to (t-1228). */}
                    {balance.mayChange && topUp.available
                      ? t('topUp.offBody')
                      : t('topUp.offBodyViewer')}
                  </p>
                </>
              ) : (
                <>
                  <p className="font-medium">
                    {topUp.state === 'on' || topUp.state === 'in_flight'
                      ? t('topUp.on')
                      : t('topUp.notWorking')}
                  </p>
                  {topUp.settings.thresholdMicros !== null && (
                    <p className="text-muted-foreground">
                      {t('topUp.onBody', {
                        threshold: amount(topUp.settings.thresholdMicros),
                        pack: pack?.label ?? topUp.settings.packKey ?? '',
                      })}
                    </p>
                  )}
                </>
              )}
              {topUpHref && (
                <a href={topUpHref} className="underline">
                  {t('topUp.link')}
                </a>
              )}
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
