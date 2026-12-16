import type { Metadata } from 'next';
import Link from 'next/link';
import { Plus, Users } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { API } from '@/lib/api/endpoints';
import { requireServerData } from '@/lib/api/server-load';
import type { AgentProfileRow } from '@/components/admin/orchestration/agent-profile-form';
import {
  SharedSettingsEditOnly,
  SharedSettingsReadOnlyNotice,
} from '@/components/admin/shared-settings-access';
import { PageHeader } from '@/components/admin/page-parts/page-header';
import { SectionCard } from '@/components/admin/page-parts/section-card';
import { TableCard } from '@/components/admin/page-parts/table-card';

type ProfileListRow = AgentProfileRow & { agentCount: number; updatedAt: string };

export const metadata: Metadata = {
  title: 'Agent Profiles · AI Orchestration',
  description: 'Reusable persona, brand voice, and guardrails that agents inherit.',
};

/** A failed load throws to the admin error boundary, not "No profiles yet" (#518). */
async function getProfiles(): Promise<ProfileListRow[]> {
  const { data } = await requireServerData<ProfileListRow[]>(
    `${API.ADMIN.ORCHESTRATION.AGENT_PROFILES}?page=1&limit=50`
  );
  return data;
}

export default async function AgentProfilesListPage() {
  const profiles = await getProfiles();

  return (
    <div className="space-y-6">
      <PageHeader
        description={<>Shared persona / voice / guardrails that agents inherit and override.</>}
        help={{
          title: 'What is an agent profile?',
          contentClassName: 'w-96',
          body: (
            <>
              <p>
                A profile is a reusable bundle of <strong>persona</strong>,{' '}
                <strong>brand voice</strong>, and <strong>guardrails</strong>. Multiple agents can
                attach to the same profile and inherit those defaults — change the profile once, the
                agents pick it up.
              </p>
              <p className="mt-2">
                Each agent can override or append per-field, so role-specific tweaks stay local
                while shared identity stays central.
              </p>
            </>
          ),
        }}
        action={
          <SharedSettingsEditOnly>
            <Button asChild>
              <Link href="/admin/orchestration/agent-profiles/new">
                <Plus className="mr-2 h-4 w-4" />
                New profile
              </Link>
            </Button>
          </SharedSettingsEditOnly>
        }
      />

      <SharedSettingsReadOnlyNotice />

      {profiles.length === 0 ? (
        <SectionCard as="div" className="text-muted-foreground p-4 text-center text-sm">
          <Users className="mx-auto mb-2 h-8 w-8 opacity-40" />
          <p>No profiles yet.</p>
          <p className="mt-1 text-xs">
            Create a profile to share persona / brand voice / guardrails across several agents.
          </p>
        </SectionCard>
      ) : (
        <TableCard label="Agent profiles">
          <table className="w-full text-sm">
            <thead className="bg-muted/40 text-muted-foreground text-left text-xs uppercase">
              <tr>
                <th className="px-4 py-2 font-medium">Name</th>
                <th className="px-4 py-2 font-medium">Slug</th>
                <th className="px-4 py-2 font-medium">Description</th>
                <th className="px-4 py-2 text-right font-medium">Agents</th>
              </tr>
            </thead>
            <tbody>
              {profiles.map((p) => (
                <tr key={p.id} className="hover:bg-muted/30 border-t">
                  <td className="px-4 py-3">
                    <Link
                      href={`/admin/orchestration/agent-profiles/${p.id}`}
                      className="font-medium hover:underline"
                    >
                      {p.name}
                    </Link>
                  </td>
                  <td className="text-muted-foreground px-4 py-3 font-mono text-xs">{p.slug}</td>
                  <td className="text-muted-foreground px-4 py-3 text-xs">
                    {p.description ?? '—'}
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums">{p.agentCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableCard>
      )}
    </div>
  );
}
