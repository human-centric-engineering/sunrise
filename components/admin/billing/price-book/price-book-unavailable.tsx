/**
 * What the price list page says in its place when the routes do not answer
 * with a price list (§144 t-1223): AI charging is off (409
 * `ai_charging_off`, the shipped state), the viewer is not platform staff
 * (403), or it could not be loaded. Plainly, never as an empty list.
 */

import { useTranslations } from 'next-intl';

import { SectionCard } from '@/components/admin/page-parts/section-card';
import type { LoadFailure } from '@/lib/api/server-load';

export function PriceBookUnavailable({ failure }: { failure: LoadFailure }) {
  const t = useTranslations('englishOnly.staff.priceBook');
  const status = failure.kind === 'failed' ? failure.status : 404;
  return (
    <div data-testid="price-book-unavailable">
      <SectionCard as="div">
        <div className="space-y-2">
          {status === 409 ? (
            <>
              <p className="text-sm">{t('unavailable.chargingOff')}</p>
              <p className="text-muted-foreground text-sm">{t('unavailable.chargingOffHow')}</p>
            </>
          ) : status === 403 ? (
            <p className="text-muted-foreground text-sm">{t('unavailable.forbidden')}</p>
          ) : (
            <p className="text-destructive text-sm">{t('unavailable.failed')}</p>
          )}
        </div>
      </SectionCard>
    </div>
  );
}
