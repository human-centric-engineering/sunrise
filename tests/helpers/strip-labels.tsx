/**
 * Render a page or view the way the admin layout does, with the header strip's
 * label context around it, so a test can read the names it gave the strip.
 *
 * Admin pages draw no title of their own (#1444): a record page names its
 * record with `<BreadcrumbLabel>`, and that name is what a test should check.
 */
import React from 'react';
import { render, screen, type RenderResult } from '@testing-library/react';
import { BreadcrumbProvider, useBreadcrumbLabels } from '@/components/admin/breadcrumb-context';

function StripLabels() {
  return <output data-testid="strip-labels">{JSON.stringify(useBreadcrumbLabels())}</output>;
}

/** Render `ui` inside the strip's label context. */
export function renderWithStrip(ui: React.ReactElement): RenderResult {
  return render(
    <BreadcrumbProvider>
      {ui}
      <StripLabels />
    </BreadcrumbProvider>
  );
}

/** The label each segment was given, as the header strip would read it. */
export function stripLabels(): Record<string, string> {
  const raw = screen.getByTestId('strip-labels').textContent ?? '{}';
  const parsed: unknown = JSON.parse(raw);
  const out: Record<string, string> = {};
  if (parsed && typeof parsed === 'object') {
    for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string') out[k] = v;
  }
  return out;
}
