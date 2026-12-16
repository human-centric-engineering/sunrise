import type { Metadata } from 'next';

import { WebhookForm } from '@/components/admin/orchestration/webhook-form';
import { WebhookTestButton } from '@/components/admin/orchestration/webhook-test-button';
import { WebhookDeliveries } from '@/components/admin/orchestration/webhook-deliveries';
import { API } from '@/lib/api/endpoints';
import { requireServerData } from '@/lib/api/server-load';
import { BreadcrumbLabel } from '@/components/admin/breadcrumb-context';
import { SectionCard } from '@/components/admin/page-parts/section-card';

export const metadata: Metadata = {
  title: 'Edit Event Subscription · AI Orchestration',
  description: 'Edit webhook subscription and view delivery history.',
};

interface WebhookDetail {
  id: string;
  channel: 'webhook' | 'email';
  url: string | null;
  emailAddress: string | null;
  events: string[];
  agentIds: string[];
  workflowIds: string[];
  isActive: boolean;
  description: string | null;
  maxAttempts: number;
  retryBackoffMs: number[];
  createdAt: string;
  updatedAt: string;
  /** Sent back as If-Match by the edit form's save (§122 t-899). */
  version: string;
}

export default async function WebhookDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // A 404 is a missing subscription; any other failure reaches the error boundary.
  const { data: webhook } = await requireServerData<WebhookDetail>(
    API.ADMIN.ORCHESTRATION.webhookById(id),
    { notFound: true }
  );

  return (
    <div className="space-y-8">
      <BreadcrumbLabel
        segment={id}
        label={webhook.description || webhook.url || webhook.emailAddress || 'Subscription'}
      />

      <WebhookForm mode="edit" webhook={webhook} />

      <SectionCard
        title="Test connectivity"
        description={
          <>
            Send a <code>ping</code> event to verify your endpoint is reachable and responding.
          </>
        }
        action={<WebhookTestButton webhookId={webhook.id} />}
      />

      <WebhookDeliveries webhookId={webhook.id} />
    </div>
  );
}
