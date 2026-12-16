import type { Metadata } from 'next';

import { AgentProfileForm } from '@/components/admin/orchestration/agent-profile-form';
import { SharedSettingsReadOnlyNotice } from '@/components/admin/shared-settings-access';
import { BreadcrumbLabel } from '@/components/admin/breadcrumb-context';

export const metadata: Metadata = {
  title: 'New agent profile · AI Orchestration',
  description: 'Define reusable persona, brand voice, and guardrails for one or more agents.',
};

export default function NewAgentProfilePage() {
  return (
    <div className="space-y-6">
      <BreadcrumbLabel segment="new" label="New profile" />

      <SharedSettingsReadOnlyNotice />

      <AgentProfileForm mode="create" />
    </div>
  );
}
