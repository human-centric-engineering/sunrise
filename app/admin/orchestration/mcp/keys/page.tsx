import type { Metadata } from 'next';

import { McpKeysList } from '@/components/admin/orchestration/mcp/mcp-keys-list';
import { API } from '@/lib/api/endpoints';
import { requireServerData } from '@/lib/api/server-load';
import { PageHeader } from '@/components/admin/page-parts/page-header';

export const metadata: Metadata = {
  title: 'MCP API Keys · AI Orchestration',
  description: 'Manage API keys for MCP client authentication.',
};

interface ApiKeyRow {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  isActive: boolean;
  expiresAt: string | null;
  lastUsedAt: string | null;
  rateLimitOverride: number | null;
  createdAt: string;
  creator: { name: string; email: string };
}

/** A failed load throws to the admin error boundary rather than an empty list (#518). */
async function getKeys(): Promise<ApiKeyRow[]> {
  const { data } = await requireServerData<ApiKeyRow[]>(
    `${API.ADMIN.ORCHESTRATION.MCP_KEYS}?page=1&limit=50`
  );
  return data;
}

export default async function McpKeysPage() {
  const keys = await getKeys();

  return (
    <div className="space-y-6">
      <PageHeader
        description={
          <>
            Each MCP client needs an API key to connect. Keys control what the client can do via
            scopes — create one key per client, with only the permissions it needs.
          </>
        }
        help={{
          title: 'MCP API Keys',
          body: (
            <>
              <p>
                API keys authenticate external MCP clients connecting to your server. Each key has
                configurable scopes that control what the client can do.
              </p>
              <p className="text-foreground mt-2 font-medium">Scopes</p>
              <ul className="list-disc space-y-1 pl-4">
                <li>
                  <code className="text-xs">tools:list</code> — list available tools
                </li>
                <li>
                  <code className="text-xs">tools:execute</code> — call tools
                </li>
                <li>
                  <code className="text-xs">resources:read</code> — read data resources
                </li>
                <li>
                  <code className="text-xs">prompts:read</code> — access prompt templates
                </li>
              </ul>
              <p className="text-foreground mt-2 font-medium">Security</p>
              <p>
                Keys are shown once at creation — store them securely. Revoke immediately if
                compromised. The key hash is stored, never the plaintext.
              </p>
            </>
          ),
        }}
      />

      <McpKeysList initialKeys={keys} />
    </div>
  );
}
