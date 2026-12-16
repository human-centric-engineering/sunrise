'use client';

/**
 * The price list page's error boundary (§144 t-1223): a render that throws
 * shows the admin error card, with a way back to the list.
 *
 * @see https://nextjs.org/docs/app/api-reference/file-conventions/error
 */

import { Receipt } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { PRICE_BOOK_PAGE_PATH } from '@/components/admin/billing/price-book/price-book-view';
import { RouteErrorBoundary } from '@/components/errors/route-error-boundary';

export default function PriceBookError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}): React.ReactElement {
  const t = useTranslations('englishOnly.staff.priceBook');
  return (
    <RouteErrorBoundary
      error={error}
      retry={retry}
      boundaryName="PriceBookError"
      tag="admin"
      title={t('errorTitle')}
      description={t('errorDescription')}
      fallback={{
        label: t('backToList'),
        href: PRICE_BOOK_PAGE_PATH,
        icon: <Receipt className="mr-2 h-4 w-4" />,
      }}
    />
  );
}
