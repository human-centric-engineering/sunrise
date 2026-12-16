/**
 * The table card (#1444): a table inside its card, with its toolbar (search,
 * filters) above and paging below. The table runs edge to edge; the region is
 * named for a screen reader by `label`.
 *
 * Server-renderable: no hooks. The toolbar and paging are whatever the page
 * already has; this part only places them.
 */

import { SectionCard } from '@/components/admin/page-parts/section-card';

export interface TableCardProps {
  /** What the region is called to a screen reader ("Users"). */
  label: string;
  /** The card's title row, when the page shows more than one table. */
  title?: React.ReactNode;
  /** One line under the title. */
  description?: React.ReactNode;
  /** The card's own action, at the right of the title row. */
  action?: React.ReactNode;
  /** Search and filters, above the table. */
  toolbar?: React.ReactNode;
  /** Paging, or a note about the rows. */
  footer?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}

export function TableCard({
  label,
  title,
  description,
  action,
  toolbar,
  footer,
  className,
  children,
}: TableCardProps) {
  return (
    <SectionCard
      as={title === undefined ? 'div' : 'section'}
      title={title}
      description={description}
      action={action}
      footer={footer}
      flush
      className={className}
    >
      <div role="region" aria-label={label} data-page-part="table-card">
        {toolbar !== undefined && <div className="border-b p-4">{toolbar}</div>}
        <div className="overflow-x-auto">{children}</div>
      </div>
    </SectionCard>
  );
}
