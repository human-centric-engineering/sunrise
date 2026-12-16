import type { Metadata } from 'next';

import { EvaluationForm } from '@/components/admin/orchestration/evaluation-form';
import { API } from '@/lib/api/endpoints';
import { requireServerData } from '@/lib/api/server-load';
import { BreadcrumbLabel } from '@/components/admin/breadcrumb-context';
import { PageHeader } from '@/components/admin/page-parts/page-header';

export const metadata: Metadata = {
  title: 'New Evaluation · AI Orchestration',
  description: 'Create a new agent evaluation session.',
};

interface AgentOption {
  id: string;
  name: string;
}

export default async function NewEvaluationPage() {
  // The form cannot work without its agent list, so a failed load reaches the
  // error boundary rather than offering an empty dropdown (#518).
  const { data: agents } = await requireServerData<AgentOption[]>(
    `${API.ADMIN.ORCHESTRATION.AGENTS}?page=1&limit=100`
  );

  return (
    <div className="space-y-6">
      <BreadcrumbLabel segment="new" label="New evaluation" />

      <PageHeader description="Create an evaluation session to test and annotate an agent’s responses." />

      <EvaluationForm agents={agents} />
    </div>
  );
}
