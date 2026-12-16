import type { Metadata } from 'next';
import { SharedSettingsReadOnlyNotice } from '@/components/admin/shared-settings-access';

import { McpSettingsForm } from '@/components/admin/orchestration/mcp/mcp-settings-form';
import { API } from '@/lib/api/endpoints';
import { requireServerData, ServerLoadError } from '@/lib/api/server-load';
import { logger } from '@/lib/logging';
import { mcpSettingsResponseSchema, type McpSettingsResponse } from '@/lib/validations/mcp';
import { PageHeader } from '@/components/admin/page-parts/page-header';

export const metadata: Metadata = {
  title: 'MCP Settings · AI Orchestration',
  description: 'Configure MCP server rate limits and audit retention.',
};

/**
 * Required: the form falls back to defaults when it has no settings, and
 * saving those would overwrite the real ones. A failed load throws to the
 * admin error boundary instead (#518).
 */
async function getSettings(): Promise<McpSettingsResponse> {
  const path = API.ADMIN.ORCHESTRATION.MCP_SETTINGS;
  const { data } = await requireServerData<unknown>(path);
  const parsed = mcpSettingsResponseSchema.safeParse(data);
  if (!parsed.success) {
    logger.error('MCP settings page: settings response did not parse', parsed.error, { path });
    throw new ServerLoadError(path, { kind: 'failed', status: 200, code: null });
  }
  return parsed.data;
}

export default async function McpSettingsPage() {
  const settings = await getSettings();

  return (
    <div className="space-y-6">
      <PageHeader description={<>Configure rate limits and audit log retention.</>} />

      <SharedSettingsReadOnlyNotice />

      <McpSettingsForm initialSettings={settings} />
    </div>
  );
}
