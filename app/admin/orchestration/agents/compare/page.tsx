import type { Metadata } from 'next';

import { AgentComparisonView } from '@/components/admin/orchestration/agent-comparison-view';
import { BreadcrumbLabel } from '@/components/admin/breadcrumb-context';
import { PageHeader } from '@/components/admin/page-parts/page-header';

export const metadata: Metadata = {
  title: 'Compare Agents · AI Orchestration',
  description: 'Side-by-side performance comparison of two AI agents.',
};

/**
 * Admin — Agent comparison page.
 *
 * URL: /admin/orchestration/agents/compare?a=id1&b=id2
 *
 * If either agent ID is missing, renders an error message with
 * a link back to the agents list.
 */
export default async function CompareAgentsPage({
  searchParams,
}: {
  searchParams: Promise<{ a?: string; b?: string }>;
}) {
  const { a, b } = await searchParams;

  if (!a || !b) {
    return (
      <div className="space-y-6">
        <BreadcrumbLabel segment="compare" label="Compare agents" />
        <PageHeader
          description="Select exactly two agents from the agents list to compare them."
          links={[{ label: 'Agents list', href: '/admin/orchestration/agents' }]}
        />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <BreadcrumbLabel segment="compare" label="Compare agents" />
      <PageHeader
        description={
          <>
            Side-by-side comparison of configuration, usage stats, and cost. Select two agents from
            the list to compare their model, instructions, capabilities, and spend.
          </>
        }
      />

      <AgentComparisonView agentIdA={a} agentIdB={b} />
    </div>
  );
}
