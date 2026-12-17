/**
 * The section card (#1444): how an admin page groups what it shows. A card
 * with a hairline edge on the admin canvas, and an optional title row holding
 * the card's own action. Nothing on a page built from these parts sits on the
 * canvas except the page header row.
 *
 * Drawn only from theme tokens (`card`, `border`, `muted-foreground`), so a
 * fork restyles every card from its brand theme without editing a page.
 *
 * Server-renderable: its one hook, `useId`, runs on the server too.
 */

import { useId } from 'react';

import { cn } from '@/lib/utils';

export interface SectionCardProps {
  /** The card's title; omit for a card that is only a container. */
  title?: React.ReactNode;
  /** One line under the title. */
  description?: React.ReactNode;
  /** The card's own action, at the right of the title row. */
  action?: React.ReactNode;
  /** A foot row: a note, paging, a link onward. */
  footer?: React.ReactNode;
  /** Drop the body's padding, for a table or a list that runs edge to edge. */
  flush?: boolean;
  /** `section` (the default) names a region by its title; `div` for a plain container. */
  as?: 'section' | 'div';
  /**
   * The title's id, for a control that names itself by it. A titled section is
   * named by its title whether or not this is given; without it the id is generated.
   */
  titleId?: string;
  /** The card's own id, for a link to it (`#ai-balance`). */
  id?: string;
  /**
   * The id of a heading inside the card that names the region, for a card
   * whose body draws its own heading row (a heading beside a filter or an ⓘ).
   */
  labelledBy?: string;
  className?: string;
  children?: React.ReactNode;
}

export function SectionCard({
  title,
  description,
  action,
  footer,
  flush = false,
  as: Tag = 'section',
  titleId,
  id,
  labelledBy,
  className,
  children,
}: SectionCardProps) {
  const generatedId = useId();
  const headingId = titleId ?? generatedId;
  const hasHead = title !== undefined || description !== undefined || action !== undefined;
  return (
    <Tag
      id={id}
      className={cn('bg-card text-card-foreground rounded-xl border', className)}
      data-page-part="section-card"
      aria-labelledby={
        Tag === 'section'
          ? (labelledBy ?? (title !== undefined ? headingId : undefined))
          : undefined
      }
    >
      {hasHead && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
          <div className="min-w-0">
            {title !== undefined && (
              <h2 id={headingId} className="text-base font-semibold">
                {title}
              </h2>
            )}
            {description !== undefined && (
              <div className="text-muted-foreground mt-0.5 text-sm">{description}</div>
            )}
          </div>
          {action !== undefined && <div className="flex-none">{action}</div>}
        </div>
      )}
      {children !== undefined && <div className={cn(!flush && 'p-4')}>{children}</div>}
      {footer !== undefined && (
        <div className="text-muted-foreground flex flex-wrap items-center justify-between gap-3 border-t px-4 py-2.5 text-sm">
          {footer}
        </div>
      )}
    </Tag>
  );
}
