/**
 * A note (#1444): one line on a tinted band. Information has no icon, so an
 * ⓘ on an admin page always means help that opens (`<FieldHelp>`); a warning
 * keeps its triangle.
 *
 * Drawn from the `tone-info` and `tone-warning` theme tokens. `role` passes
 * through: `status` for news the page just learned (back from checkout),
 * `alert` for a failure, `note` (the default) for a standing remark.
 *
 * Server-renderable: no hooks.
 */

import { AlertTriangle } from 'lucide-react';

import { cn } from '@/lib/utils';

export interface NoteProps {
  tone?: 'info' | 'warning';
  role?: 'note' | 'status' | 'alert';
  className?: string;
  children: React.ReactNode;
}

export function Note({ tone = 'info', role = 'note', className, children }: NoteProps) {
  return (
    <div
      role={role}
      className={cn(
        'flex items-start gap-2 rounded-lg px-3 py-2 text-sm',
        tone === 'warning'
          ? 'bg-tone-warning text-tone-warning-foreground'
          : 'bg-tone-info text-tone-info-foreground',
        className
      )}
      data-page-part="note"
      data-tone={tone}
    >
      {tone === 'warning' && <AlertTriangle className="mt-0.5 h-4 w-4 flex-none" aria-hidden />}
      <div className="min-w-0">{children}</div>
    </div>
  );
}
