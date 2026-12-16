import type { Metadata } from 'next';
import { SharedSettingsReadOnlyNotice } from '@/components/admin/shared-settings-access';

import { McpResourcesList } from '@/components/admin/orchestration/mcp/mcp-resources-list';
import { API } from '@/lib/api/endpoints';
import { requireServerData } from '@/lib/api/server-load';
import { PageHeader } from '@/components/admin/page-parts/page-header';

export const metadata: Metadata = {
  title: 'MCP Resources · AI Orchestration',
  description: 'Manage data endpoints exposed to MCP clients.',
};

interface ResourceRow {
  id: string;
  uri: string;
  name: string;
  description: string;
  mimeType: string;
  resourceType: string;
  isEnabled: boolean;
}

/** A failed load throws to the admin error boundary rather than an empty list (#518). */
async function getResources(): Promise<ResourceRow[]> {
  const { data } = await requireServerData<ResourceRow[]>(
    `${API.ADMIN.ORCHESTRATION.MCP_RESOURCES}?page=1&limit=50`
  );
  return data;
}

export default async function McpResourcesPage() {
  const resources = await getResources();

  return (
    <div className="space-y-6">
      <PageHeader
        description={
          <>
            Read-only data endpoints that MCP clients can browse — your knowledge base, agents, and
            workflows exposed via the <code>sunrise://</code> URI scheme, plus any resource types
            this app registered in <code>lib/app/mcp-resources.ts</code> under their own scheme.
          </>
        }
        help={{
          title: 'MCP Resources',
          body: (
            <>
              <p>
                Resources are read-only data endpoints that MCP clients can browse and read. They
                return data from your knowledge base, agent configs, and workflows.
              </p>
              <p className="text-foreground mt-2 font-medium">Resources vs Tools</p>
              <p>
                <strong className="text-foreground">Tools</strong> execute actions (send email, run
                query). <strong className="text-foreground">Resources</strong> just return data
                (list agents, search knowledge). Clients typically read resources first for context,
                then call tools to take action.
              </p>
              <p className="text-foreground mt-2 font-medium">How clients use them</p>
              <p>
                An MCP client like Cursor calls <code className="text-xs">resources/list</code> to
                discover available resources, then <code className="text-xs">resources/read</code>{' '}
                with a URI to fetch data. The client needs a key with{' '}
                <code className="text-xs">resources:read</code> scope.
              </p>
            </>
          ),
        }}
      />

      <SharedSettingsReadOnlyNotice />

      <McpResourcesList initialResources={resources} />
    </div>
  );
}
