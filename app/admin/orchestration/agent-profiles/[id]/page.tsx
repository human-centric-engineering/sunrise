import type { Metadata } from 'next';

import {
  AgentProfileForm,
  type AgentProfileRow,
} from '@/components/admin/orchestration/agent-profile-form';
import { API } from '@/lib/api/endpoints';
import { requireServerData } from '@/lib/api/server-load';
import { SharedSettingsReadOnlyNotice } from '@/components/admin/shared-settings-access';
import { BreadcrumbLabel } from '@/components/admin/breadcrumb-context';

export const metadata: Metadata = {
  title: 'Edit agent profile · AI Orchestration',
  description: 'Update the persona, brand voice, and guardrails shared by attached agents.',
};

export default async function EditAgentProfilePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  // A 404 is a missing profile; any other failure reaches the error boundary.
  const { data: profile } = await requireServerData<AgentProfileRow>(
    API.ADMIN.ORCHESTRATION.agentProfileById(id),
    { notFound: true }
  );

  return (
    <div className="space-y-6">
      <BreadcrumbLabel segment={id} label={profile.name} />

      <SharedSettingsReadOnlyNotice />

      <AgentProfileForm mode="edit" profile={profile} />
    </div>
  );
}
