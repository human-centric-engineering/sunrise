'use client';

/**
 * The page header row (#1444): what an admin page puts above its cards.
 *
 * It has no title of its own. The admin header strip is the page's one title
 * (`components/admin/admin-header.tsx`): a segment is named there, and a
 * record page names its record with `<BreadcrumbLabel>`. So a page built from
 * these parts renders no heading at the top: one line on what it is for, an ⓘ
 * for anything longer, then its buttons.
 *
 * The buttons, left to right: links to other pages, each a visible button
 * with an arrow; a lone secondary action as a plain button; the one main
 * action; and a ⋯ menu, last, only for two or more secondary actions. A link
 * never goes in the ⋯ menu (a menu item has no `href`): nobody guesses a link
 * is behind an actions button, and a one-item menu opens as what looks like a
 * tooltip. See `.context/ui/admin-page-parts.md`.
 */

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { ArrowRight, MoreHorizontal } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { FieldHelp } from '@/components/ui/field-help';
import { cn } from '@/lib/utils';

/** A secondary action on this page. Going to another page is a `PageLink`, never this. */
export interface PageMenuItem {
  label: string;
  onSelect: () => void;
  /** Read out instead of `label` when the label alone does not say what it acts on. */
  ariaLabel?: string;
  disabled?: boolean;
}

/** Another page this one leads to, drawn as a visible button. */
export interface PageLink {
  label: string;
  href: string;
}

export interface PageHeaderProps {
  /** One line: what the page is for, or what the record is. */
  description?: React.ReactNode;
  /** The ⓘ beside the description, for what the line has no room to say. */
  help?: {
    title: string;
    body: React.ReactNode;
    /** Widens the popover for a body of several paragraphs, e.g. `w-96`. */
    contentClassName?: string;
  };
  /** Other pages this one leads to, each a visible button before the actions. */
  links?: readonly PageLink[];
  /** The one main action, usually a `<Button>`. */
  action?: React.ReactNode;
  /** Secondary actions: one is drawn as a button, two or more go in a ⋯ menu after the action. */
  menu?: readonly PageMenuItem[];
  className?: string;
}

export function PageHeader({ description, help, links, action, menu, className }: PageHeaderProps) {
  const t = useTranslations('admin.shell');
  const pageLinks = links ?? [];
  const actions = menu ?? [];
  const lone = actions.length === 1 ? actions[0] : null;
  const hasMenu = actions.length > 1;
  const hasButtons = pageLinks.length > 0 || actions.length > 0 || action !== undefined;
  const hasLine = description !== undefined || help !== undefined;

  return (
    <div
      className={cn('flex flex-wrap items-start justify-between gap-x-4 gap-y-2', className)}
      data-page-part="page-header"
    >
      {hasLine && (
        // A div, not a p: a description may lead with a badge, which is a div.
        <div className="text-muted-foreground flex min-w-0 flex-wrap items-center gap-1.5 text-sm">
          {description !== undefined && <span>{description}</span>}
          {help && (
            <FieldHelp
              title={help.title}
              ariaLabel={t('aboutPage', { title: help.title })}
              contentClassName={help.contentClassName}
            >
              {help.body}
            </FieldHelp>
          )}
        </div>
      )}
      {hasButtons && (
        // Allowed to wrap, so a row with several buttons fits a phone.
        <div className="ml-auto flex max-w-full flex-none flex-wrap items-center justify-end gap-2">
          {pageLinks.map((link, i) => (
            <Button key={`${i}-${link.href}`} variant="outline" asChild>
              <Link href={link.href}>
                {link.label}
                <ArrowRight className="ml-1.5 h-4 w-4" aria-hidden />
              </Link>
            </Button>
          ))}
          {lone && (
            <Button
              type="button"
              variant="outline"
              onClick={lone.onSelect}
              aria-label={lone.ariaLabel}
              disabled={lone.disabled}
            >
              {lone.label}
            </Button>
          )}
          {action}
          {hasMenu && (
            // Not modal: an item that opens a dialog while a modal menu is still
            // closing can leave `pointer-events: none` on <body>.
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="icon" aria-label={t('moreActions')}>
                  <MoreHorizontal className="h-4 w-4" aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {actions.map((item, i) => (
                  <DropdownMenuItem
                    key={`${i}-${item.label}`}
                    onSelect={item.onSelect}
                    aria-label={item.ariaLabel}
                    disabled={item.disabled}
                  >
                    {item.label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      )}
    </div>
  );
}
