import type { Metadata } from 'next';

import { ApprovalsTabs } from '@/components/admin/orchestration/approvals-tabs';
import { API } from '@/lib/api/endpoints';
import { requireServerData } from '@/lib/api/server-load';
import { parsePaginationMeta } from '@/lib/validations/common';
import type { PaginationMeta } from '@/types/api';
import type { ExecutionListItem } from '@/types/orchestration';
import { PageHeader } from '@/components/admin/page-parts/page-header';

export const metadata: Metadata = {
  title: 'Approval Queue · AI Orchestration',
  description: 'Review and approve or reject paused workflow executions.',
};

const EMPTY_META: PaginationMeta = {
  page: 1,
  limit: 25,
  total: 0,
  totalPages: 1,
};

/** A failed load throws to the error boundary: an empty queue reads as "nothing to approve" (#518). */
async function getPendingApprovals(): Promise<{
  approvals: ExecutionListItem[];
  meta: PaginationMeta;
}> {
  const params = new URLSearchParams({
    page: '1',
    limit: '25',
    status: 'paused_for_approval',
  });
  const { data, meta } = await requireServerData<ExecutionListItem[]>(
    `${API.ADMIN.ORCHESTRATION.EXECUTIONS}?${params.toString()}`
  );
  return { approvals: data, meta: parsePaginationMeta(meta) ?? EMPTY_META };
}

export default async function ApprovalQueuePage() {
  const { approvals, meta } = await getPendingApprovals();

  return (
    <div className="space-y-6">
      <PageHeader
        description={<>Review and approve or reject paused workflow executions.</>}
        help={{
          title: 'What is the approval queue?',
          contentClassName: 'w-96 max-h-80 overflow-y-auto',
          body: (
            <>
              <p>
                Workflows with a <strong>human_approval</strong> step pause execution and wait for
                an admin to review and approve or reject before continuing.
              </p>
              <p className="text-foreground mt-2 font-medium">This page</p>
              <p>
                Lists all paused executions awaiting your decision. Expand a row to see context
                (approval prompt, cost summary, previous steps, input data), then approve with
                optional notes or reject with a required reason.
              </p>
              <p className="text-foreground mt-2 font-medium">Approve vs Reject</p>
              <p>
                <strong>Approve</strong> resumes the workflow from the approval step. Add optional
                notes for the audit trail.
              </p>
              <p className="mt-1">
                <strong>Reject</strong> permanently cancels the execution with your reason recorded
                in the error message. This cannot be undone.
              </p>
              <p className="text-foreground mt-2 font-medium">Sidebar badge</p>
              <p>
                The orange badge next to &quot;Approval Queue&quot; in the sidebar shows the number
                of pending approvals. It refreshes on each page navigation.
              </p>
            </>
          ),
        }}
      />

      <ApprovalsTabs initialApprovals={approvals} initialMeta={meta} />
    </div>
  );
}
