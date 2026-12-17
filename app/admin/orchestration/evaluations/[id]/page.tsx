import type { Metadata } from 'next';

import { EvaluationRunner } from '@/components/admin/orchestration/evaluation-runner';
import { API } from '@/lib/api/endpoints';
import { requireServerData } from '@/lib/api/server-load';
import { BreadcrumbLabel } from '@/components/admin/breadcrumb-context';
import { PageHeader } from '@/components/admin/page-parts/page-header';

export const metadata: Metadata = {
  title: 'Evaluation · AI Orchestration',
  description: 'Run or view an agent evaluation session.',
};

interface EvaluationSession {
  id: string;
  title: string;
  description?: string | null;
  status: string;
  summary?: string | null;
  improvementSuggestions?: string[] | null;
  agent?: { id: string; name: string; slug: string } | null;
  createdAt: string;
  completedAt?: string | null;
  metadata?: Record<string, unknown> | null;
}

export default async function EvaluationDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  // A 404 is a missing evaluation; any other failure reaches the error boundary.
  const { data: evaluation } = await requireServerData<EvaluationSession>(
    API.ADMIN.ORCHESTRATION.evaluationById(id),
    { notFound: true }
  );

  return (
    <div className="space-y-6">
      <BreadcrumbLabel segment={id} label={evaluation.title} />

      <PageHeader description={evaluation.description ?? undefined} />

      <EvaluationRunner evaluation={evaluation} />
    </div>
  );
}
