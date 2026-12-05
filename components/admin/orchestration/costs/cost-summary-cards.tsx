'use client';

/**
 * CostSummaryCards — 4-card grid at the top of the costs page.
 *
 * Today / This week / This month / Projected month. Projected is
 * derived client-side from `month / daysElapsed * daysInMonth` so a
 * new `/costs/summary` field isn't required for this purely-UI metric.
 *
 * Each figure is the platform's spend. Spend on an organisation's own AI key
 * (§137) is billed to that organisation by the vendor, so it is shown under
 * the figure as its own line, when there is any, rather than in it.
 *
 * All values null-safe: a missing summary renders `—` in every card
 * rather than throwing, matching the dashboard stats-cards posture.
 */

import { useTranslations } from 'next-intl';

import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { FieldHelp } from '@/components/ui/field-help';
import { Usd } from '@/components/admin/orchestration/costs/usd';
import type { CostSummary } from '@/lib/orchestration/llm/cost-reports';

export interface CostSummaryCardsProps {
  summary: CostSummary | null;
  /** Inject `now` in tests so the projection is deterministic. */
  now?: Date;
}

function projectedMonth(monthSpend: number, now: Date): number {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const dayOfMonth = now.getUTCDate();
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  if (dayOfMonth <= 0) return monthSpend;
  return (monthSpend / dayOfMonth) * daysInMonth;
}

/** The line under a figure naming its window's spend on organisations' own keys, if any. */
function OwnKeyLine({ value }: { value: number | undefined }) {
  // English-only (#1450): the console stays English, catalogued so an app can reword the tenant.
  const t = useTranslations('englishOnly.orchestration.costs');
  if (!value || value <= 0) return null;
  return (
    <p className="text-muted-foreground mt-1 text-xs" data-testid="own-key-spend">
      {t.rich('plusOwnKeys', { amount: () => <Usd value={value} /> })}
    </p>
  );
}

export function CostSummaryCards({ summary, now }: CostSummaryCardsProps) {
  const t = useTranslations('englishOnly.orchestration.costs');
  const today = summary ? summary.totals.today - summary.ownKey.today : null;
  const week = summary ? summary.totals.week - summary.ownKey.week : null;
  const month = summary ? summary.totals.month - summary.ownKey.month : null;
  const effectiveNow = now ?? new Date();
  const projected =
    summary && Number.isFinite(month ?? NaN) && (month ?? 0) >= 0
      ? projectedMonth(month ?? 0, effectiveNow)
      : null;

  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" data-testid="cost-summary-cards">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-muted-foreground text-sm font-medium">Today</CardTitle>
        </CardHeader>
        <CardContent>
          <Usd value={today} className="text-2xl font-semibold" />
          <OwnKeyLine value={summary?.ownKey.today} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-muted-foreground text-sm font-medium">This week</CardTitle>
        </CardHeader>
        <CardContent>
          <Usd value={week} className="text-2xl font-semibold" />
          <p className="text-muted-foreground mt-1 text-xs">Rolling 7 days (UTC)</p>
          <OwnKeyLine value={summary?.ownKey.week} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-muted-foreground text-sm font-medium">This month</CardTitle>
        </CardHeader>
        <CardContent>
          <Usd value={month} className="text-2xl font-semibold" />
          <p className="text-muted-foreground mt-1 text-xs">Since the 1st (UTC)</p>
          <OwnKeyLine value={summary?.ownKey.month} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-muted-foreground flex items-center gap-1 text-sm font-medium">
            Projected month
            <FieldHelp title="Projected month-end spend">
              <p>
                Extrapolates the current month-to-date spend to the end of the month using a simple
                per-day run rate: <code>month ÷ days elapsed × days in month</code>.
              </p>
              <p>
                Treat this as a rough forecast. It assumes traffic stays constant and does not
                account for weekend or time-of-day patterns.
              </p>
              <p>{t('projectedPlatformOnly')}</p>
            </FieldHelp>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <Usd value={projected} className="text-2xl font-semibold" />
        </CardContent>
      </Card>
    </div>
  );
}
