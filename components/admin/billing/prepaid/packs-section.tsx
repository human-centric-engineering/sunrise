'use client';

/**
 * PrepaidPacksSection — the packs an org can buy (§144 t-1219, design A1 §2).
 *
 * One card per pack on sale in the org's currency: its name, what it adds,
 * its price with "plus tax" or "including tax", how long it lasts, and a
 * button named for it. The button starts the pack's checkout at the payment
 * provider (`POST …/billing/packs/checkout`) and goes there; the balance
 * rises once the provider confirms payment.
 *
 * Shown only to a viewer the server says may buy (`mayBuy`, the balance
 * view's `mayChange`): it tests no role. Given the packs; its only request is
 * its own checkout.
 */

import { useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { z } from 'zod';

import { balanceAmount, moneyAmount } from '@/components/admin/billing/prepaid/format';
import type { BalanceMeasure, OrgBalanceJson } from '@/components/admin/billing/prepaid/types';
import { SaveError } from '@/components/forms/form-error';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { apiClient } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';

export interface PrepaidPacksSectionProps {
  orgId: string;
  /** The packs on sale; `null` when they could not be read. */
  packs: OrgBalanceJson['packs'];
  measure: BalanceMeasure;
  /** Whether this viewer may buy: the server's answer. Nothing renders when not. */
  mayBuy: boolean;
  /** The section's anchor, for links to it. */
  id?: string;
  /** Where the browser goes; replaced in tests. */
  navigate?: (url: string) => void;
}

/** The checkout's answer: where to send the browser. */
const checkoutAnswerSchema = z.object({ url: z.string().url() });

export function PrepaidPacksSection({
  orgId,
  packs,
  measure,
  mayBuy,
  id = 'buy',
  navigate = (url) => window.location.assign(url),
}: PrepaidPacksSectionProps) {
  const t = useTranslations('admin.billing.prepaid.packs');
  const locale = useLocale();
  const [buying, setBuying] = useState<string | null>(null);
  const [failedPack, setFailedPack] = useState<string | null>(null);
  const save = useSaveFailure({ fallback: t('failed'), fields: NO_SERVER_FIELDS });

  if (!mayBuy) return null;

  const buy = async (packKey: string) => {
    save.clear();
    setFailedPack(null);
    setBuying(packKey);
    try {
      const answer: unknown = await apiClient.post(API.ORGS.billingPackCheckout(orgId), {
        body: { packKey },
      });
      const parsed = checkoutAnswerSchema.safeParse(answer);
      if (!parsed.success) throw new Error(t('failed'));
      navigate(parsed.data.url);
    } catch (error) {
      setFailedPack(packKey);
      save.report(error);
      setBuying(null);
    }
  };

  return (
    <section id={id} className="space-y-3" data-testid="prepaid-packs">
      <div>
        <h2 className="text-lg font-semibold">
          {measure.unit ? t('heading', { unit: measure.unit.plural }) : t('headingMoney')}
        </h2>
        <p className="text-muted-foreground text-sm">{t('intro')}</p>
      </div>
      {packs === null ? (
        <p role="alert" className="text-destructive text-sm">
          {t('loadFailed')}
        </p>
      ) : packs.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t('none')}</p>
      ) : (
        <div className="grid gap-4 sm:grid-cols-[repeat(auto-fit,minmax(240px,1fr))]">
          {packs.map((pack) => (
            <Card key={pack.key} data-testid={`pack-${pack.key}`}>
              <CardHeader>
                <CardTitle className="text-base">{pack.label}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                <p className="text-2xl font-semibold">
                  {balanceAmount(locale, pack.micros, measure)}
                </p>
                <p>
                  {moneyAmount(locale, pack.priceMinor, pack.currency)}{' '}
                  <span className="text-muted-foreground">
                    {pack.taxInclusive ? t('includingTax') : t('plusTax')}
                  </span>
                </p>
                <p className="text-muted-foreground">
                  {pack.expiresAfterDays === null
                    ? t('neverExpires')
                    : t('validFor', { days: pack.expiresAfterDays })}
                </p>
                <div className="space-y-2 pt-2">
                  <Button
                    onClick={() => void buy(pack.key)}
                    disabled={buying !== null}
                    className="w-full sm:w-auto"
                  >
                    {buying === pack.key ? t('buying') : t('buy', { pack: pack.label })}
                  </Button>
                  {failedPack === pack.key && <SaveError failure={save.failure} />}
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </section>
  );
}
