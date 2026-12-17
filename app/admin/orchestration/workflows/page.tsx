import type { Metadata } from 'next';

import { WorkflowsTable } from '@/components/admin/orchestration/workflows-table';
import { API } from '@/lib/api/endpoints';
import { loadServerData } from '@/lib/api/server-load';
import { parsePaginationMeta } from '@/lib/validations/common';
import type { AiWorkflowListItem } from '@/types/orchestration';
import type { PaginationMeta } from '@/types/api';
import { PageHeader } from '@/components/admin/page-parts/page-header';

export const metadata: Metadata = {
  title: 'Workflows · AI Orchestration',
  description: 'Design, validate and run multi-step AI workflows.',
};

const EMPTY_META: PaginationMeta = {
  page: 1,
  limit: 25,
  total: 0,
  totalPages: 1,
};

/**
 * Admin — Workflows list page (Phase 5 Session 5.1a).
 *
 * Server shell that pre-renders the first page of workflows and hands the
 * result to `<WorkflowsTable>` for client-side search / sort / pagination /
 * mutations. A failed load does not throw: the table shows its own
 * "Failed to load workflows" error banner above the empty table, which
 * `loadServerData` drives and logs (#518).
 */
async function getWorkflows(): Promise<{
  workflows: AiWorkflowListItem[];
  meta: PaginationMeta;
  error: string | null;
}> {
  const result = await loadServerData<AiWorkflowListItem[]>(
    `${API.ADMIN.ORCHESTRATION.WORKFLOWS}?page=1&limit=25`
  );
  if (!result.ok) return { workflows: [], meta: EMPTY_META, error: 'Failed to load workflows' };
  return {
    workflows: result.data,
    meta: parsePaginationMeta(result.meta) ?? EMPTY_META,
    error: null,
  };
}

export default async function WorkflowsListPage() {
  const { workflows, meta, error } = await getWorkflows();

  return (
    <div className="space-y-6">
      <PageHeader
        description={
          <>Design, validate, and run multi-step AI workflows built from pattern blocks.</>
        }
        help={{
          title: 'What are workflows?',
          contentClassName: 'w-96 max-h-80 overflow-y-auto',
          body: (
            <>
              <p>
                A workflow is a multi-step AI pipeline that chains prompts, agent calls, routing
                logic, and evaluation gates into a directed graph. Instead of a single agent
                answering one question, a workflow orchestrates several steps — each feeding its
                output to the next.
              </p>
              <p className="text-foreground mt-2 font-medium">How it works</p>
              <p>
                You design workflows visually using the builder canvas. Pattern blocks (prompt,
                chain, route, evaluate, etc.) are connected into a DAG. At runtime the engine walks
                the graph step by step, tracking tokens, cost, and errors at each stage.
              </p>
              <p className="text-foreground mt-2 font-medium">This page</p>
              <p>
                Create, validate, and launch workflows. Click a workflow to open the visual builder.
              </p>
            </>
          ),
        }}
      />

      <WorkflowsTable initialWorkflows={workflows} initialMeta={meta} initialError={error} />
    </div>
  );
}
