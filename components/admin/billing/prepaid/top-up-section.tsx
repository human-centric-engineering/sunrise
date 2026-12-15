'use client';

/**
 * PrepaidTopUpSection — automatic top-up (§144 t-1219, design A1 §3, A2, A3).
 *
 * One box for the state the server reports (off, on, a payment on its way,
 * the bank needing the cardholder, waiting for a card, paused, paused for a
 * price rise with both prices (t-1229), the monthly maximum reached, not
 * available), and the settings form.
 *
 * **The terms are the server's, word for word.** The form fetches them again
 * (`GET …/top-up?thresholdMicros=&packKey=&monthlyMaximumMinor=`) whenever a
 * setting changes, shows their text as sent, and saves with their digest. A
 * `terms_changed` refusal fetches and shows the new terms and asks again.
 *
 * Its controls show when the server says this viewer may change top-up
 * (`mayChange`); anyone else sees the same boxes read-only. It tests no role.
 * Given the view; its only requests are its own: the terms, and the save.
 */

import { useEffect, useMemo, useState } from 'react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';

import { balanceAmount, moneyAmount } from '@/components/admin/billing/prepaid/format';
import type { BalanceMeasure, TopUpJson } from '@/components/admin/billing/prepaid/types';
import { SaveError } from '@/components/forms/form-error';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { FieldHelp } from '@/components/ui/field-help';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { APIClientError, apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import {
  microsDecimal,
  minorDecimal,
  parseMinor,
  parseScaled,
  toBigInt,
} from '@/lib/billing/balance/amounts';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';

export interface PrepaidTopUpSectionProps {
  orgId: string;
  /** The org's name, for "I agree … on behalf of [org]". */
  orgName: string;
  /** The view; `null` when it could not be loaded. */
  topUp: TopUpJson | null;
  measure: BalanceMeasure;
  /** Where a "buy a pack" link goes. */
  buyHref?: string;
  /** The section's anchor. */
  id?: string;
  /** How long to wait after a setting changes before fetching its terms. */
  termsDelayMs?: number;
}

/** The form's fields, as typed. */
interface Draft {
  threshold: string;
  maximum: string;
  packKey: string;
}

/** The three settings the form's fields read as, or which are missing. */
interface Parsed {
  thresholdMicros: bigint | null;
  monthlyMaximumMinor: bigint | null;
  packKey: string | null;
}

const DEFAULT_TERMS_DELAY_MS = 400;

function draftFrom(view: TopUpJson): Draft {
  const currency = view.currency;
  return {
    threshold: view.settings.thresholdMicros ? microsDecimal(view.settings.thresholdMicros) : '',
    // A maximum agreed in another currency is not carried across (t-1245,
    // review round 1): the same minor units would mean another amount.
    maximum:
      view.settings.monthlyMaximumMinor && currency && view.priceRise?.cause !== 'currency'
        ? minorDecimal(view.settings.monthlyMaximumMinor, currency)
        : '',
    // A pack no longer on sale (a price-rise pause's "gone" case) starts the
    // form on one that is, so its terms can be fetched (review round 3).
    packKey:
      view.settings.packKey && view.packs.some((p) => p.key === view.settings.packKey)
        ? view.settings.packKey
        : (view.packs[0]?.key ?? ''),
  };
}

function parse(draft: Draft, currency: string | null): Parsed {
  const threshold = parseScaled(draft.threshold, 6);
  const maximum = currency ? parseMinor(draft.maximum, currency) : null;
  return {
    thresholdMicros: threshold !== null && threshold > 0n ? threshold : null,
    monthlyMaximumMinor: maximum !== null && maximum > 0n ? maximum : null,
    packKey: draft.packKey || null,
  };
}

function termsQuery(parsed: Parsed): string | null {
  if (parsed.thresholdMicros === null || parsed.monthlyMaximumMinor === null || !parsed.packKey) {
    return null;
  }
  const query = new URLSearchParams({
    thresholdMicros: parsed.thresholdMicros.toString(),
    packKey: parsed.packKey,
    monthlyMaximumMinor: parsed.monthlyMaximumMinor.toString(),
  });
  return query.toString();
}

export function PrepaidTopUpSection({
  orgId,
  orgName,
  topUp,
  measure,
  buyHref,
  id = 'top-up',
  termsDelayMs = DEFAULT_TERMS_DELAY_MS,
}: PrepaidTopUpSectionProps) {
  const t = useTranslations('admin.billing.prepaid.topUp');
  const locale = useLocale();
  const format = useFormatter();
  const [view, setView] = useState(topUp);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(topUp ? draftFrom(topUp) : null);
  const [terms, setTerms] = useState<TopUpJson['terms']>(null);
  const [termsProblem, setTermsProblem] = useState<string | null>(null);
  const [loadingTerms, setLoadingTerms] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [saving, setSaving] = useState(false);
  const save = useSaveFailure({ fallback: t('saveFailed'), fields: NO_SERVER_FIELDS });

  const currency = view?.currency ?? null;
  const parsed = useMemo(() => (draft ? parse(draft, currency) : null), [draft, currency]);
  const query = parsed ? termsQuery(parsed) : null;

  // The terms follow the settings: fetched again whenever one changes, and
  // never shown for settings other than the ones on screen.
  useEffect(() => {
    if (!editing || query === null) return;
    let live = true;
    const timer = setTimeout(() => {
      setLoadingTerms(true);
      apiClient
        .get<TopUpJson>(`${API.ORGS.billingTopUp(orgId)}?${query}`)
        .then((answer) => {
          if (!live) return;
          setTerms(answer.terms);
          setTermsProblem(answer.termsUnavailable?.message ?? null);
        })
        .catch((error: unknown) => {
          if (!live) return;
          setTerms(null);
          setTermsProblem(error instanceof Error ? error.message : t('termsFailed'));
        })
        .finally(() => {
          if (live) setLoadingTerms(false);
        });
    }, termsDelayMs);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [editing, query, orgId, termsDelayMs, t]);

  if (view === null || draft === null) {
    return (
      <Card id={id}>
        <CardHeader>
          <CardTitle>{t('heading')}</CardTitle>
        </CardHeader>
        <CardContent>
          <p role="alert" className="text-destructive text-sm">
            {t('loadFailed')}
          </p>
        </CardContent>
      </Card>
    );
  }

  const amount = (micros: string) => balanceAmount(locale, micros, measure);
  const money = (minor: string) => moneyAmount(locale, minor, view.currency);
  // The maximum and the month's top-ups are in the currency the terms were
  // agreed in, which may not be the org's now (t-1245, review round 2), in
  // every state: the server says which (t-1246).
  const agreedMoney = (minor: string) =>
    moneyAmount(locale, minor, view.month.currency ?? view.currency);
  const date = (iso: string) => format.dateTime(new Date(iso), 'short');
  const pack = view.packs.find((p) => p.key === view.settings.packKey) ?? null;
  const mayChange = view.mayChange && view.available;
  // Turning off is never refused for the provider: whoever may buy can always end
  // consent, even while top-up cannot be offered (review round 1).
  const mayTurnOff = view.mayChange && view.settings.enabled;
  const shownTerms = query !== null ? terms : null;

  const change = (field: keyof Draft, value: string) => {
    const next = { ...draft, [field]: value };
    setDraft(next);
    // Only settings that read differently need new terms: a value typed
    // another way ("0200" for "200") keeps the ones shown (review round 2).
    if (termsQuery(parse(next, currency)) !== query) {
      setTerms(null);
      setAgreed(false);
    }
  };

  const open = () => {
    save.clear();
    setDraft(draftFrom(view));
    setTerms(null);
    setAgreed(false);
    setEditing(true);
  };

  const refetchTerms = async () => {
    if (query === null) return;
    const answer = await apiClient.get<TopUpJson>(`${API.ORGS.billingTopUp(orgId)}?${query}`);
    setTerms(answer.terms);
    setTermsProblem(answer.termsUnavailable?.message ?? null);
  };

  const submit = async () => {
    save.clear();
    const problems: Array<{ field: string; message: string }> = [];
    if (parsed?.thresholdMicros == null)
      problems.push({ field: 'top-up-threshold', message: t('invalidThreshold') });
    if (parsed?.monthlyMaximumMinor == null)
      problems.push({ field: 'top-up-maximum', message: t('invalidMaximum') });
    if (!parsed?.packKey) problems.push({ field: 'top-up-pack', message: t('invalidPack') });
    if (save.block(problems)) return;
    if (!shownTerms) {
      save.show(t('noTerms'));
      return;
    }
    if (!agreed) {
      save.block([{ field: 'top-up-agree', message: t('mustAgree') }]);
      return;
    }
    setSaving(true);
    try {
      const answer = await apiClient.put<TopUpJson>(API.ORGS.billingTopUp(orgId), {
        body: {
          thresholdMicros: parsed?.thresholdMicros?.toString(),
          packKey: parsed?.packKey,
          monthlyMaximumMinor: parsed?.monthlyMaximumMinor?.toString(),
          termsDigest: shownTerms.digest,
        },
      });
      setView(answer);
      setEditing(false);
      setAgreed(false);
    } catch (error) {
      if (
        error instanceof APIClientError &&
        error.status === 409 &&
        error.details?.reason === 'terms_changed'
      ) {
        setAgreed(false);
        await refetchTerms().catch(() => setTerms(null));
        save.show(t('termsChanged'));
      } else {
        save.report(error);
      }
    } finally {
      setSaving(false);
    }
  };

  const turnOff = async () => {
    save.clear();
    setSaving(true);
    try {
      const answer = await apiClient.delete<TopUpJson>(API.ORGS.billingTopUp(orgId));
      setView(answer);
      setEditing(false);
    } catch (error) {
      save.report(error);
    } finally {
      setSaving(false);
    }
  };

  const charged = toBigInt(view.month.chargedMinor);
  const maximum = view.month.maximumMinor ? toBigInt(view.month.maximumMinor) : null;
  const percent =
    maximum && maximum > 0n
      ? Number((charged * 100n) / maximum > 100n ? 100n : (charged * 100n) / maximum)
      : 0;
  const maximumWords = view.settings.maximumIncludesTax ? t('includingTax') : t('excludingTax');

  return (
    <Card id={id} data-testid="prepaid-top-up">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <CardTitle>{t('heading')}</CardTitle>
            {view.state !== 'off' && view.available && (
              <Badge variant="secondary">{t(`tag.${tagOf(view.state, view.priceRise)}`)}</Badge>
            )}
          </div>
          {!editing && view.state !== 'off' && (mayChange || mayTurnOff) && (
            <div className="flex flex-wrap gap-2">
              {mayChange && (
                <Button variant="outline" onClick={open} disabled={saving}>
                  {t('change')}
                </Button>
              )}
              {mayTurnOff && (
                <Button variant="outline" onClick={() => void turnOff()} disabled={saving}>
                  {saving ? t('turningOff') : t('turnOff')}
                </Button>
              )}
            </div>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {!view.available ? (
          <p data-testid="top-up-state">
            {/* "You can still buy a pack" only to a viewer who may (t-1228). */}
            {view.mayChange ? t('state.unavailable') : t('state.unavailableViewer')}
          </p>
        ) : (
          <StateBox
            view={view}
            pack={pack}
            amount={amount}
            money={money}
            date={date}
            buyHref={view.mayChange ? buyHref : undefined}
            onAgreeAgain={mayChange && !editing ? open : undefined}
          />
        )}

        {view.available && view.state !== 'off' && !editing && (
          <>
            <dl className="grid gap-4 sm:grid-cols-3">
              <div>
                <dt className="text-muted-foreground text-xs">{t('threshold')}</dt>
                <dd className="font-medium">
                  {view.settings.thresholdMicros ? amount(view.settings.thresholdMicros) : '—'}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground text-xs">{t('pack')}</dt>
                <dd className="font-medium">
                  {pack
                    ? t('packLine', {
                        pack: pack.label,
                        amount: amount(pack.micros),
                        price: money(pack.priceMinor),
                        tax: pack.taxInclusive ? t('includingTax') : t('plusTax'),
                      })
                    : // A pack no longer on sale: the server's name for it (round 2).
                      (view.priceRise?.packLabel ?? view.settings.packKey ?? '—')}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground text-xs">{t('maximum')}</dt>
                <dd className="font-medium">
                  {view.settings.monthlyMaximumMinor
                    ? `${agreedMoney(view.settings.monthlyMaximumMinor)}, ${maximumWords}`
                    : '—'}
                </dd>
              </div>
            </dl>
            {maximum !== null && (
              <div className="space-y-1.5">
                <p>
                  {t('thisMonth', {
                    charged: agreedMoney(view.month.chargedMinor),
                    maximum: agreedMoney(view.month.maximumMinor ?? '0'),
                  })}
                </p>
                <div
                  className="bg-muted h-2 rounded-full"
                  role="img"
                  aria-label={t('thisMonthBar', { percent })}
                >
                  <div className="bg-primary h-2 rounded-full" style={{ width: `${percent}%` }} />
                </div>
              </div>
            )}
            {view.consent && (
              <div className="text-muted-foreground space-y-1">
                <p>
                  {view.agreedBy
                    ? t('agreedBy', { name: view.agreedBy, date: date(view.consent.agreedAt) })
                    : t('agreedOn', { date: date(view.consent.agreedAt) })}
                </p>
                <details>
                  <summary className="cursor-pointer underline">{t('readAgreed')}</summary>
                  <p
                    className="text-foreground mt-2 rounded-md border p-3 whitespace-pre-wrap"
                    data-testid="top-up-agreed-terms"
                  >
                    {view.consent.text}
                  </p>
                </details>
              </div>
            )}
          </>
        )}

        {mayChange && view.state === 'off' && !editing && (
          <Button onClick={open}>{t('turnOn')}</Button>
        )}

        {mayChange && editing && (
          <form
            method="post"
            noValidate
            className="space-y-4 rounded-md border p-4"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <div className="grid gap-4 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="top-up-threshold">
                  {t('threshold')}{' '}
                  <FieldHelp title={t('threshold')}>
                    <p>{t('help.threshold')}</p>
                  </FieldHelp>
                </Label>
                <Input
                  id="top-up-threshold"
                  name="top-up-threshold"
                  inputMode="decimal"
                  value={draft.threshold}
                  onChange={(e) => change('threshold', e.target.value)}
                />
                <p className="text-muted-foreground text-xs">
                  {t('inUnit', { unit: measure.unit.plural })}
                </p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="top-up-maximum">
                  {t('maximum')}{' '}
                  <FieldHelp title={t('maximum')}>
                    <p>{t('help.maximum', { tax: maximumWords })}</p>
                  </FieldHelp>
                </Label>
                <Input
                  id="top-up-maximum"
                  name="top-up-maximum"
                  inputMode="decimal"
                  value={draft.maximum}
                  onChange={(e) => change('maximum', e.target.value)}
                />
                <p className="text-muted-foreground text-xs">
                  {t('inCurrency', { currency: (currency ?? '').toUpperCase() })}, {maximumWords}
                </p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="top-up-pack">
                  {t('pack')}{' '}
                  <FieldHelp title={t('pack')}>
                    <p>{t('help.pack')}</p>
                  </FieldHelp>
                </Label>
                <select
                  id="top-up-pack"
                  name="top-up-pack"
                  className="border-input bg-background h-10 w-full rounded-md border px-3 text-sm"
                  value={draft.packKey}
                  onChange={(e) => change('packKey', e.target.value)}
                >
                  {view.packs.map((p) => (
                    <option key={p.key} value={p.key}>
                      {t('packOption', {
                        pack: p.label,
                        amount: amount(p.micros),
                        price: money(p.priceMinor),
                      })}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="space-y-2">
              <h3 className="font-medium">{t('agreeingTo')}</h3>
              {query === null ? (
                <p className="text-muted-foreground">{t('fillSettings')}</p>
              ) : loadingTerms && !shownTerms ? (
                <p className="text-muted-foreground">{t('loadingTerms')}</p>
              ) : shownTerms ? (
                <p className="rounded-md border p-3 whitespace-pre-wrap" data-testid="top-up-terms">
                  {shownTerms.text}
                </p>
              ) : (
                <p role="alert" className="text-destructive">
                  {termsProblem ?? t('termsFailed')}
                </p>
              )}
            </div>

            {view.state === 'off' && <p className="text-muted-foreground">{t('cardNote')}</p>}

            <div className="flex items-start gap-2">
              <Checkbox
                id="top-up-agree"
                name="top-up-agree"
                checked={agreed}
                disabled={!shownTerms}
                onCheckedChange={(checked) => setAgreed(checked === true)}
              />
              <Label htmlFor="top-up-agree" className="leading-snug font-normal">
                {t('agree', { org: orgName })}
              </Label>
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap gap-2">
                <Button type="submit" disabled={saving || !shownTerms || !agreed}>
                  {saving
                    ? t('saving')
                    : view.state === 'off'
                      ? t('agreeAndTurnOn')
                      : t('agreeAndSave')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setEditing(false)}
                  disabled={saving}
                >
                  {t('cancel')}
                </Button>
              </div>
              <SaveError failure={save.failure} />
            </div>
          </form>
        )}

        {!editing && <SaveError failure={save.failure} />}
      </CardContent>
    </Card>
  );
}

interface StateBoxProps {
  view: TopUpJson;
  pack: TopUpJson['packs'][number] | null;
  amount: (micros: string) => string;
  money: (minor: string) => string;
  date: (iso: string) => string;
  buyHref?: string;
  /** Opens the settings form at the terms in force now; given to a viewer who may change top-up. */
  onAgreeAgain?: () => void;
}

/** The badge beside the heading: a price-rise pause says why (t-1241). */
function tagOf(
  state: Exclude<TopUpJson['state'], 'off'>,
  rise: TopUpJson['priceRise']
): Exclude<TopUpJson['state'], 'off'> | 'price_tax' | 'pack_gone' | 'currency_changed' {
  if (state !== 'price_rose') return state;
  if (rise?.cause === 'currency') return 'currency_changed';
  if (rise?.cause === 'withdrawn' || rise?.cause === 'no_price') return 'pack_gone';
  if (rise?.cause === 'tax' && rise.currentMinor) return 'price_tax';
  return 'price_rose';
}

/**
 * What the page says for the state the server reports: one box at a time. A
 * viewer the server says may not buy (`view.mayChange` false) reads each
 * state without being told to buy, raise or agree to anything, and without
 * the owner named (t-1228).
 */
function StateBox({ view, pack, amount, money, date, buyHref, onAgreeAgain }: StateBoxProps) {
  const t = useTranslations('admin.billing.prepaid.topUp.state');
  const locale = useLocale();
  const buyer = view.mayChange;
  const buy = buyHref ? (
    <a href={buyHref} className="underline">
      {t('buyLink')}
    </a>
  ) : null;
  switch (view.state) {
    case 'off':
      return <p data-testid="top-up-state">{t('off')}</p>;
    case 'on':
      return (
        <p data-testid="top-up-state">
          {t('on', {
            threshold: view.settings.thresholdMicros ? amount(view.settings.thresholdMicros) : '—',
            pack: pack?.label ?? view.settings.packKey ?? '',
          })}
        </p>
      );
    case 'in_flight':
      return (
        <p role="status" data-testid="top-up-state">
          {t('inFlight', { date: view.inFlight ? date(view.inFlight.createdAt) : '—' })}
        </p>
      );
    case 'needs_customer':
      return (
        <p role="status" data-testid="top-up-state">
          {t(buyer ? 'needsCustomer' : 'needsCustomerViewer', {
            amount: pack ? money(pack.priceMinor) : '—',
            date: view.inFlight ? date(view.inFlight.createdAt) : '—',
          })}
        </p>
      );
    case 'card_needed':
      return (
        <p role="status" data-testid="top-up-state">
          {t(buyer ? 'cardNeeded' : 'cardNeededViewer')} {buy}
        </p>
      );
    case 'paused':
      return (
        <p role="status" data-testid="top-up-state">
          {t(buyer ? 'paused' : 'pausedViewer', {
            date: view.settings.pausedAt ? date(view.settings.pausedAt) : '—',
          })}{' '}
          {buy}
        </p>
      );
    case 'price_rose': {
      // Both prices, in the consent's currency (t-1229). A viewer who may not
      // buy reads it without being asked to agree (t-1228).
      const rise = view.priceRise;
      const inConsent = (minor: string) => moneyAmount(locale, minor, rise?.currency ?? null);
      const values = {
        // The server's name for it: a pack no longer on sale is not in `packs`.
        pack: rise?.packLabel ?? pack?.label ?? view.settings.packKey ?? '',
        agreed: rise ? inConsent(rise.agreedMinor) : '—',
        current: rise?.currentMinor ? inConsent(rise.currentMinor) : '—',
        date: rise?.pausedAt ? date(rise.pausedAt) : '—',
      };
      const gone = !rise?.currentMinor;
      // Back at or below the price agreed since the pause: no "more than" (review round 2).
      const back =
        !gone && rise !== null && toBigInt(rise.currentMinor ?? '0') <= toBigInt(rise.agreedMinor);
      // The pack no longer sold in the consent's currency (t-1241): another
      // pack must be chosen, so the button says so.
      const packGone = rise?.cause === 'withdrawn' || rise?.cause === 'no_price';
      // Before the job has paused there is no date (t-1246): the wording
      // states none rather than an invented one.
      const base =
        rise?.cause === 'currency'
          ? rise.pausedAt
            ? 'currencyChanged'
            : 'currencyChangedNotYet'
          : rise?.cause === 'withdrawn'
            ? 'packWithdrawn'
            : rise?.cause === 'no_price'
              ? 'packNoPrice'
              : rise?.cause === 'tax' && !gone
                ? 'priceTax'
                : gone
                  ? 'priceRoseGone'
                  : back
                    ? 'priceRoseBack'
                    : 'priceRose';
      const key = buyer ? base : (`${base}Viewer` as const);
      return (
        <div role="status" data-testid="top-up-state" className="space-y-2">
          <p>
            {t(key, {
              ...values,
              currency: (rise?.currency ?? '').toUpperCase(),
              // The currency change (t-1245): the org's now, and the one agreed in.
              current:
                rise?.cause === 'currency' ? (view.currency ?? '—').toUpperCase() : values.current,
              agreedCurrency: (rise?.currency ?? '').toUpperCase(),
            })}
          </p>
          {buyer && onAgreeAgain && (
            <Button size="sm" onClick={onAgreeAgain}>
              {t(packGone ? 'choosePack' : 'agreeAgain')}
            </Button>
          )}
        </div>
      );
    }
    case 'at_maximum':
      return (
        <p role="status" data-testid="top-up-state">
          {t(buyer ? 'atMaximum' : 'atMaximumViewer', {
            // In the currency the maximum was agreed in (t-1246).
            charged: moneyAmount(
              locale,
              view.month.chargedMinor,
              view.month.currency ?? view.currency
            ),
            maximum: moneyAmount(
              locale,
              view.month.maximumMinor ?? '0',
              view.month.currency ?? view.currency
            ),
          })}
        </p>
      );
  }
}
