'use client';

import { useTranslations } from 'next-intl';

export interface ErrorReferenceProps {
  /** From `recordFailure()`, `APIClientError.reference` or `useErrorReference()`. */
  reference: string;
  className?: string;
}

/**
 * The line that shows an error's reference. One click selects the whole code,
 * ready to copy.
 */
export function ErrorReference({ reference, className }: ErrorReferenceProps): React.ReactElement {
  const t = useTranslations('errors');
  return (
    <p className={className}>
      {t.rich('reference', {
        reference,
        code: (chunks) => <span className="font-mono select-all">{chunks}</span>,
      })}
    </p>
  );
}
