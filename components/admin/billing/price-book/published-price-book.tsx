/**
 * PublishedPriceBook — one published price list version, read only (§144
 * t-1223, design C4).
 *
 * No `'use client'` and no controls: a published version is never edited,
 * deleted or unpublished, so the page offers none. Every section the editor
 * has, as text and tables, showing only what applies to how the app
 * charges. The heading carries the status and "Read only"; a version not in
 * force yet says when it starts, which version applies until then, and that
 * changing it means a new draft. A value that differs from the version
 * before is marked in amber with what it was. Token rates show all four
 * prices a call is charged at (t-1226): in, out, cache read and cache write,
 * a cache rate left out reading as the in rate, as it is charged.
 */

import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { sectionsFor } from '@/components/admin/billing/price-book/editor-values';
import {
  balanceKeysOf,
  changeLabels,
  formatBalance,
  formatChangeValue,
  formatPercent,
  formatPrice,
  isWholeItem,
  keyName,
  priceBookVersionHref,
  type ChangeContext,
  type PriceBookT,
  type StaffChargingView,
} from '@/components/admin/billing/price-book/price-book-view';
import { VersionStatusBadge } from '@/components/admin/billing/price-book/version-status-badge';
import { Badge } from '@/components/ui/badge';
import { ClientDate } from '@/components/ui/client-date';
import {
  changeAt,
  diffPriceBooks,
  type PriceBookChange,
  type PublishedVersionStatus,
} from '@/lib/billing/price-book-diff';
import { fromScaledInteger, groupThousands, MICROS_DECIMALS } from '@/lib/billing/decimal-amount';
import { UNIT_BALANCE_KEY, type PriceBookContentWire } from '@/lib/validations/price-book';
import { SectionCard } from '@/components/admin/page-parts/section-card';
import { PageHeader } from '@/components/admin/page-parts/page-header';

export interface PublishedPriceBookProps {
  version: {
    number: number;
    effectiveFrom: string;
    publishedAt: string | null;
    publishedByName: string | null;
    note: string | null;
  };
  status: PublishedVersionStatus | undefined;
  content: PriceBookContentWire;
  charging: StaffChargingView;
  /** The version before, to mark what changed; null for the first. */
  previous: { number: number; content: PriceBookContentWire } | null;
  /** The version in force now, for a version not in force yet; null when none is. */
  inForceNow: { id: string; number: number } | null;
}

/** The four prices a call is charged at, in the editor's order. */
const RATE_PARTS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;

function Was({
  change,
  previous,
  ctx,
}: {
  change: PriceBookChange | undefined;
  previous: number | null;
  ctx: ChangeContext;
}) {
  if (!change || previous === null) return null;
  return (
    <span className="text-tone-warning-foreground ml-1 text-xs">
      {isWholeItem(change)
        ? ctx.t('published.newHere', { number: previous })
        : ctx.t('published.was', {
            value: formatChangeValue(change, change.before, ctx),
            number: previous,
          })}
    </span>
  );
}

export function PublishedPriceBook({
  version,
  status,
  content,
  charging,
  previous,
  inForceNow,
}: PublishedPriceBookProps) {
  const tRaw = useTranslations('englishOnly.staff.priceBook');
  // Several keys are built from a server path (`rates.${part}`), which the
  // key type cannot name; a key the catalogue lacks fails the component tests.
  const t: PriceBookT = (key, values) => tRaw(key as Parameters<typeof tRaw>[0], values);
  const shown = sectionsFor(charging);
  const balanceKeys = balanceKeysOf();
  const changes = previous ? diffPriceBooks(previous.content, content) : [];
  const ctx: ChangeContext = {
    charging,
    t,
    ...changeLabels(previous?.content ?? null, content),
  };
  const prev = previous?.number ?? null;
  const exactUnit = (micros: string) => groupThousands(fromScaledInteger(micros, MICROS_DECIMALS));

  return (
    <div className="space-y-6">
      <PageHeader
        description={
          <>
            <span className="mb-1 flex flex-wrap items-center gap-2">
              <VersionStatusBadge status={status} />
              <Badge variant="secondary">{t('published.readOnly')}</Badge>
            </span>
            <span className="block">
              {t('published.by', { name: version.publishedByName ?? t('versions.accountRemoved') })}{' '}
              {version.publishedAt && <ClientDate date={version.publishedAt} showTime />}
              {version.note && <> · {t('published.note', { note: version.note })}</>}
            </span>
            <span className="block">
              {t('published.inForceFrom')} <ClientDate date={version.effectiveFrom} showTime />
            </span>
          </>
        }
      />

      {status?.kind === 'starts' && (
        <div
          role="status"
          className="border-tone-warning-foreground/40 bg-tone-warning rounded-lg border p-4 text-sm"
          data-testid="not-in-force"
        >
          <p className="font-semibold">{t('published.notYet')}</p>
          <p>
            {t('published.startsOn')} <ClientDate date={version.effectiveFrom} showTime />.{' '}
            {inForceNow ? (
              <>
                {t('published.untilThen')}{' '}
                <Link href={priceBookVersionHref(inForceNow.id)} className="text-primary underline">
                  {t('versions.versionN', { number: inForceNow.number })}
                </Link>
                .{' '}
              </>
            ) : (
              `${t('published.untilThenNone')} `
            )}
            {t('published.toAlter')}
          </p>
        </div>
      )}

      <div className="grid gap-4 md:grid-cols-2">
        <SectionCard
          titleId="pv-worth"
          title={t('sections.unitWorth', { unit: charging.unit.singular })}
        >
          <div className="space-y-2 text-sm">
            {balanceKeys.map((key) => (
              <p key={key}>
                {content.microsPerUsd[key] === undefined
                  ? t('published.notSet', {
                      what: t('fields.perUsd', { key: keyName(key, charging) }),
                    })
                  : t('values.perUsd', {
                      amount: exactUnit(content.microsPerUsd[key]),
                      key: keyName(key, charging),
                    })}
                <Was change={changeAt(changes, 'conversion', key)} previous={prev} ctx={ctx} />
              </p>
            ))}
            {Object.keys(content.unitValue).length > 0 && (
              <p>
                {t('published.shownAs', {
                  unit: charging.unit.singular,
                  values: Object.entries(content.unitValue)
                    .map(([currency, micros]) => `${exactUnit(micros)} ${currency.toUpperCase()}`)
                    .join(t('editor.or')),
                })}
                {Object.keys(content.unitValue).map((currency) => (
                  <Was
                    key={currency}
                    change={changeAt(changes, 'unitValue', currency)}
                    previous={prev}
                    ctx={ctx}
                  />
                ))}
              </p>
            )}
            {shown.ownKeyFee && (
              <p>
                {t('fields.ownKeyFee')}:{' '}
                {content.ownKeyFeeBps === null
                  ? t('values.none')
                  : formatPercent(content.ownKeyFeeBps)}
                <Was change={changeAt(changes, 'ownKeyFee')} previous={prev} ctx={ctx} />
              </p>
            )}
          </div>
        </SectionCard>

        <SectionCard titleId="pv-tiers" title={t('sections.tiers')}>
          <div className="space-y-2 text-sm">
            <table className="w-full">
              <tbody>
                {content.tiers.map((tier) => (
                  <tr key={tier.key} className="border-b last:border-0">
                    <td className="py-1.5 pr-2">
                      {tier.label}{' '}
                      {content.defaultTier === tier.key && (
                        <Badge variant="secondary" className="ml-1">
                          {t('published.default')}
                        </Badge>
                      )}
                      {changeAt(changes, 'tiers', tier.key)?.kind === 'added' && prev !== null && (
                        <span className="text-tone-warning-foreground ml-1 text-xs">
                          {t('published.newHere', { number: prev })}
                        </span>
                      )}
                    </td>
                    <td className="py-1.5 text-right">
                      {t('published.markup', { percent: formatPercent(tier.markupBps) })}
                      <Was
                        change={changeAt(changes, 'tiers', tier.key, 'markupBps')}
                        previous={prev}
                        ctx={ctx}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </SectionCard>
      </div>

      <SectionCard titleId="pv-packs" title={t('sections.packs')}>
        <div className="space-y-3">
          {content.packs.length === 0 ? (
            <p className="text-muted-foreground text-sm">{t('editor.noPacks')}</p>
          ) : (
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full min-w-[760px] text-sm">
                <thead>
                  <tr className="text-muted-foreground border-b text-left text-xs">
                    <th className="px-3 py-2 font-medium">{t('published.pack')}</th>
                    {charging.currencies.map((currency) => (
                      <th key={currency} className="px-3 py-2 text-right font-medium">
                        {currency.toUpperCase()}
                      </th>
                    ))}
                    <th className="px-3 py-2 font-medium">{t('packFields.expiresAfterDays')}</th>
                    <th className="px-3 py-2 font-medium">{t('packFields.priceLookupKey')}</th>
                  </tr>
                </thead>
                <tbody>
                  {content.packs.map((pack) => {
                    const at = (field: string) => changeAt(changes, 'packs', pack.key, field);
                    return (
                      <tr key={pack.key} className="border-b align-top last:border-0">
                        <td className="px-3 py-2">
                          {pack.label}
                          {changeAt(changes, 'packs', pack.key)?.kind === 'added' &&
                            prev !== null && (
                              <span className="text-tone-warning-foreground ml-1 text-xs">
                                {t('published.newHere', { number: prev })}
                              </span>
                            )}
                        </td>
                        {charging.currencies.map((currency) => {
                          const price = pack.prices[currency];
                          return (
                            <td key={currency} className="px-3 py-2 text-right tabular-nums">
                              {price ? (
                                <>
                                  {formatBalance(price.micros, UNIT_BALANCE_KEY, charging)}
                                  <Was
                                    change={at(`prices.${currency}.micros`)}
                                    previous={prev}
                                    ctx={ctx}
                                  />
                                  <span className="block">
                                    {formatPrice(price.priceMinor, currency)}
                                    <Was
                                      change={at(`prices.${currency}.priceMinor`)}
                                      previous={prev}
                                      ctx={ctx}
                                    />
                                  </span>
                                  <span className="text-muted-foreground block text-xs">
                                    {price.taxInclusive
                                      ? t('published.taxIncluded')
                                      : t('published.plusTax')}
                                    {' · '}
                                    {price.taxAt === 'spend'
                                      ? t('values.taxAtSpend')
                                      : t('values.taxAtPurchase')}
                                  </span>
                                </>
                              ) : (
                                <span className="text-muted-foreground">{t('values.none')}</span>
                              )}
                            </td>
                          );
                        })}
                        <td className="px-3 py-2">
                          {pack.expiresAfterDays === null
                            ? t('editor.never')
                            : t('values.days', { days: pack.expiresAfterDays })}
                          <Was change={at('expiresAfterDays')} previous={prev} ctx={ctx} />
                        </td>
                        <td className="text-muted-foreground px-3 py-2 font-mono text-xs">
                          {pack.priceLookupKey}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </SectionCard>

      <div className="grid gap-4 md:grid-cols-2">
        {shown.tokenRates && (
          <SectionCard
            titleId="pv-rates"
            title={t('sections.tokenRates')}
            className="min-w-0 md:col-span-2"
          >
            <div className="space-y-2 text-sm">
              <p className="text-muted-foreground text-xs">{t('published.ratesIntro')}</p>
              {/* Four prices a call is charged at, so the table may scroll inside its
                box: the card is a grid item and needs `min-w-0` to let it. */}
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead>
                    <tr className="text-muted-foreground border-b text-left text-xs">
                      <th className="py-1.5 pr-2 font-medium">{t('fields.model')}</th>
                      {RATE_PARTS.map((part) => (
                        <th key={part} className="py-1.5 pl-2 text-right font-medium">
                          {t(`rates.${part}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(content.tokenRates).flatMap(([model, byKey]) =>
                      Object.entries(byKey).map(([key, rate]) => (
                        <tr key={`${model}:${key}`} className="border-b align-top last:border-0">
                          <td className="py-1.5 pr-2 font-mono text-xs whitespace-nowrap">
                            {model}
                            {balanceKeys.length > 1 && ` (${keyName(key, charging)})`}
                          </td>
                          {RATE_PARTS.map((part) => {
                            const value = rate[part];
                            return (
                              <td
                                key={part}
                                className="py-1.5 pl-2 text-right whitespace-nowrap tabular-nums"
                                data-rate={part}
                              >
                                {value === undefined ? (
                                  <span className="text-muted-foreground">
                                    {t('editor.sameAsInput')}
                                  </span>
                                ) : (
                                  formatBalance(value, key, charging)
                                )}
                                <Was
                                  change={changeAt(changes, 'tokenRates', model, `${key}.${part}`)}
                                  previous={prev}
                                  ctx={ctx}
                                />
                              </td>
                            );
                          })}
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
              <p>
                {content.fallbackMarkupBps === null
                  ? t('published.fallbackRefuse')
                  : t('published.fallbackCharge', {
                      percent: formatPercent(content.fallbackMarkupBps),
                    })}
                <Was change={changeAt(changes, 'fallback')} previous={prev} ctx={ctx} />
              </p>
            </div>
          </SectionCard>
        )}

        <SectionCard titleId="pv-plans" title={t('sections.planAllowances')} className="min-w-0">
          <div className="space-y-2 text-sm">
            {Object.keys(content.planAllowances).length === 0 ? (
              <p className="text-muted-foreground">{t('published.noAllowances')}</p>
            ) : (
              <table className="w-full">
                <tbody>
                  {Object.entries(content.planAllowances).flatMap(([plan, byKey]) =>
                    Object.entries(byKey).map(([key, micros]) => (
                      <tr key={`${plan}:${key}`} className="border-b last:border-0">
                        <td className="py-1.5 pr-2">
                          {charging.plans.find((p) => p.key === plan)?.label ?? plan}
                        </td>
                        <td className="py-1.5 text-right">
                          {t('published.eachPeriod', {
                            amount: formatBalance(micros, key, charging),
                          })}
                          <Was
                            change={changeAt(changes, 'planAllowances', plan, key)}
                            previous={prev}
                            ctx={ctx}
                          />
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            )}
          </div>
        </SectionCard>
      </div>

      <p className="text-muted-foreground text-sm">{t('published.footer')}</p>
    </div>
  );
}
