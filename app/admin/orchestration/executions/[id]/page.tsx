import type { Metadata } from 'next';
import Link from 'next/link';

import {
  ExecutionDetailView,
  type TraceCostEntryRow,
} from '@/components/admin/orchestration/execution-detail-view';
import type { RunningStep } from '@/lib/hooks/use-execution-live-poll';

// Force a fresh server fetch on every navigation so router.refresh() from the
// live-poll hook reliably re-paints with the final terminal state.
export const dynamic = 'force-dynamic';
import { API } from '@/lib/api/endpoints';
import { requireServerData } from '@/lib/api/server-load';
import type { ExecutionTraceEntry } from '@/types/orchestration';
import { PageHeader } from '@/components/admin/page-parts/page-header';
import { BreadcrumbLabel } from '@/components/admin/breadcrumb-context';

export const metadata: Metadata = {
  title: 'Execution · AI Orchestration',
  description: 'View workflow execution details and step trace.',
};

interface ExecutionDetail {
  id: string;
  workflowId: string;
  versionId: string | null;
  parentExecutionId: string | null;
  replyConversationId: string | null;
  status: string;
  totalTokensUsed: number;
  totalCostUsd: number;
  budgetLimitUsd: number | null;
  currentStep: string | null;
  inputData: unknown;
  outputData: unknown;
  errorMessage: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  supervisorVerdict: string | null;
  supervisorScore: number | null;
  supervisorReport: unknown;
  supervisorReviewedAt: string | null;
  workflow: { id: string; name: string };
}

interface ExecutionResponse {
  execution: ExecutionDetail;
  trace: ExecutionTraceEntry[];
  costEntries?: TraceCostEntryRow[];
  currentRunningSteps?: RunningStep[];
}

export default async function ExecutionDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // A 404 is a missing execution; any other failure reaches the error boundary (#518).
  const { data } = await requireServerData<ExecutionResponse>(
    API.ADMIN.ORCHESTRATION.executionById(id),
    { notFound: true }
  );

  return (
    <div className="space-y-6">
      <BreadcrumbLabel segment={id} label={`Execution ${id.slice(0, 8)}…`} />
      <PageHeader
        description={
          <>
            Workflow:{' '}
            <Link
              href={`/admin/orchestration/workflows/${data.execution.workflowId}`}
              className="hover:underline"
            >
              {data.execution.workflow.name}
            </Link>
          </>
        }
        help={{
          title: 'What is an execution?',
          contentClassName: 'w-96 max-h-80 overflow-y-auto',
          body: (
            <>
              <p>
                An execution is a single run of a workflow. It records every step the engine
                processed — inputs, outputs, tokens, cost, and errors. Think of a workflow as a
                blueprint and an execution as one run of that blueprint.
              </p>
              <p className="text-foreground mt-2 font-medium">How to read it</p>
              <p>
                The trace shows steps in order. Each step displays its type, the data it received,
                what it produced, and how long it took. Failed steps include the error message and
                which step in the chain broke.
              </p>
              <p className="text-foreground mt-2 font-medium">This page</p>
              <p>
                Inspect the step-by-step trace, see total cost and token usage, and diagnose where a
                workflow succeeded, failed, or was cancelled.
              </p>
            </>
          ),
        }}
      />

      <ExecutionDetailView
        execution={data.execution}
        trace={data.trace}
        costEntries={data.costEntries}
        initialRunningSteps={data.currentRunningSteps ?? []}
      />
    </div>
  );
}
