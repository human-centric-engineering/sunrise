// @vitest-environment happy-dom

/**
 * Unit Tests: RunDetailPage
 * (app/admin/orchestration/evaluations/runs/[id]/page.tsx)
 *
 * A thin shell: it hands the run id from the URL to RunDetailView, which
 * loads the run and names it in the header strip. The page draws no title
 * and no back link of its own (#1444).
 *
 * @see app/admin/orchestration/evaluations/runs/[id]/page.tsx
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@/components/admin/orchestration/evaluations-foundations/run-detail-view', () => ({
  RunDetailView: ({ runId }: { runId: string }) => <div data-testid="run-detail">{runId}</div>,
}));

describe('RunDetailPage', () => {
  it('hands the run id from the URL to the run view', async () => {
    const { default: RunDetailPage } =
      await import('@/app/admin/orchestration/evaluations/runs/[id]/page');

    render(await RunDetailPage({ params: Promise.resolve({ id: 'run-42' }) }));

    expect(screen.getByTestId('run-detail')).toHaveTextContent('run-42');
  });

  it('draws no title or back link of its own: the header strip holds both (#1444)', async () => {
    const { default: RunDetailPage } =
      await import('@/app/admin/orchestration/evaluations/runs/[id]/page');

    render(await RunDetailPage({ params: Promise.resolve({ id: 'run-42' }) }));

    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
});
