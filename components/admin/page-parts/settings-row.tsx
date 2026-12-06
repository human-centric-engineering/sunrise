'use client';

/**
 * A settings row (#1444): what the setting is on the left, with an ⓘ for
 * anything longer than a line, and its control on the right. Rows stack
 * inside a `<SectionCard flush>`, divided by hairlines; below `sm` the
 * control drops under its label.
 */

import { useTranslations } from 'next-intl';

import { FieldHelp } from '@/components/ui/field-help';
import { cn } from '@/lib/utils';

export interface SettingsRowProps {
  label: string;
  /** The control's id, so the label names it. */
  htmlFor?: string;
  /** One line under the label. */
  hint?: React.ReactNode;
  /** The ⓘ: what the hint has no room for. */
  help?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}

export function SettingsRow({ label, htmlFor, hint, help, className, children }: SettingsRowProps) {
  const t = useTranslations('admin.shell');
  return (
    <div
      className={cn(
        'grid gap-3 border-b px-4 py-3.5 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_minmax(0,18rem)] sm:items-center sm:gap-6',
        className
      )}
      data-page-part="settings-row"
    >
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          <label htmlFor={htmlFor} className="text-sm font-semibold">
            {label}
          </label>
          {help !== undefined && (
            <FieldHelp title={label} ariaLabel={t('aboutSetting', { label })}>
              {help}
            </FieldHelp>
          )}
        </div>
        {hint !== undefined && <p className="text-muted-foreground mt-0.5 text-sm">{hint}</p>}
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}
