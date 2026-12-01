/**
 * The footer's attribution line, drawn the same way in both footers (#561,
 * #1389). A string is plain text; a list is drawn in order, text as text and
 * each `{ label, href }` as a link.
 *
 * @see lib/footer/copyright.ts — `resolveFooterCopyright()` gives the line
 */

import { Fragment } from 'react';
import type { FooterAttributionLine } from '@/lib/footer/copyright';

export function FooterAttribution({
  line,
  className,
}: {
  line: FooterAttributionLine;
  className?: string;
}) {
  return (
    <p className={className}>
      {typeof line === 'string'
        ? line
        : line.map((part, index) =>
            typeof part === 'string' ? (
              <Fragment key={index}>{part}</Fragment>
            ) : (
              <a
                key={index}
                href={part.href}
                className="hover:text-foreground underline underline-offset-4 transition-colors"
              >
                {part.label}
              </a>
            )
          )}
    </p>
  );
}
