/**
 * /admin/orchestration/evaluations/runs/:id
 *
 * Run detail view. The client component handles polling + per-case
 * drill-in; this server page is the shell + nav crumb.
 */

import type { Metadata } from 'next';

import { RunDetailView } from '@/components/admin/orchestration/evaluations-foundations/run-detail-view';

export const metadata: Metadata = {
  title: 'Run · AI Orchestration',
};

export default async function RunDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<React.ReactElement> {
  const { id } = await params;

  return (
    <div className="space-y-6">
      <RunDetailView runId={id} />
    </div>
  );
}
