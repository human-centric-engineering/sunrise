/**
 * A published price list version's status as a tag: starts on a date, in
 * force, or replaced (§144 t-1223). No `'use client'`: the list and the
 * version page render it on the server.
 */

import { useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import type { PublishedVersionStatus } from '@/lib/billing/price-book-diff';

/** A date as the tags print it, in UTC so server and browser agree: "1 Jan 2027". */
export function shortUtcDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-GB', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

export function VersionStatusBadge({ status }: { status: PublishedVersionStatus | undefined }) {
  const t = useTranslations('englishOnly.staff.priceBook');
  if (!status) return null;
  if (status.kind === 'starts') {
    return (
      <Badge
        variant="outline"
        className="border-tone-warning-foreground/40 text-tone-warning-foreground"
      >
        {t('status.starts', { date: shortUtcDate(status.on) })}
      </Badge>
    );
  }
  if (status.kind === 'in_force') {
    return (
      <Badge
        variant="outline"
        className="border-tone-success-foreground/40 text-tone-success-foreground"
      >
        {t('status.inForce')}
      </Badge>
    );
  }
  return <Badge variant="secondary">{t('status.replaced')}</Badge>;
}
