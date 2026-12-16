import type { Metadata } from 'next';
import { SharedSettingsReadOnlyNotice } from '@/components/admin/shared-settings-access';

import { McpToolsList } from '@/components/admin/orchestration/mcp/mcp-tools-list';
import { API } from '@/lib/api/endpoints';
import { requireServerData } from '@/lib/api/server-load';
import { PageHeader } from '@/components/admin/page-parts/page-header';

export const metadata: Metadata = {
  title: 'MCP Tools · AI Orchestration',
  description: 'Manage which capabilities are exposed to MCP clients.',
};

interface ExposedToolRow {
  id: string;
  capabilityId: string;
  isEnabled: boolean;
  customName: string | null;
  customDescription: string | null;
  rateLimitPerKey: number | null;
  requiresScope: string | null;
  // MCP 2025-06-18 tool annotations
  customTitle: string | null;
  readOnlyHint: boolean | null;
  destructiveHint: boolean | null;
  idempotentHint: boolean | null;
  openWorldHint: boolean | null;
  capability: {
    id: string;
    name: string;
    slug: string;
    description: string;
    category: string;
  };
}

interface CapabilityRow {
  id: string;
  name: string;
  slug: string;
  description: string;
  category: string;
}

/**
 * Both lists are required. The capabilities are the options the "add tool"
 * picker offers: without them it would read as "nothing left to expose".
 * A failed load throws to the admin error boundary (#518).
 */
async function getExposedTools(): Promise<ExposedToolRow[]> {
  const { data } = await requireServerData<ExposedToolRow[]>(
    `${API.ADMIN.ORCHESTRATION.MCP_TOOLS}?page=1&limit=100`
  );
  return data;
}

async function getCapabilities(): Promise<CapabilityRow[]> {
  const { data } = await requireServerData<CapabilityRow[]>(
    `${API.ADMIN.ORCHESTRATION.CAPABILITIES}?page=1&limit=100`
  );
  return data;
}

export default async function McpToolsPage() {
  const [tools, capabilities] = await Promise.all([getExposedTools(), getCapabilities()]);

  return (
    <div className="space-y-6">
      <PageHeader
        description={
          <>
            Pick which of your orchestration capabilities external AI clients can discover and call.
            Each tool added here maps to an existing capability — with the same validation, rate
            limiting, and audit logging.
          </>
        }
        help={{
          title: 'MCP Tools',
          body: (
            <>
              <p>
                MCP tools are your existing capabilities exposed to external AI clients. Each tool
                maps to a capability in your orchestration system.
              </p>
              <p className="text-foreground mt-2 font-medium">Default-deny</p>
              <p>
                Nothing is exposed until you explicitly enable it. Each capability must be added
                here and toggled on before MCP clients can see or call it.
              </p>
              <p className="text-foreground mt-2 font-medium">What clients see</p>
              <p>
                MCP clients see the tool name, description, and parameter schema. They can then call
                the tool, which executes through the same capability pipeline as internal agent
                calls — with rate limiting, validation, and audit logging.
              </p>
            </>
          ),
        }}
      />

      <SharedSettingsReadOnlyNotice />

      <McpToolsList initialTools={tools} capabilities={capabilities} />
    </div>
  );
}
